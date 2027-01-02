import { Fault, fault, type Code, type Details } from './diagnostics.ts'
import { systemCode } from './runtime-io.ts'
import { pluginVersion } from './version.ts'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { posix, win32 } from 'node:path'
import type { AgentSession, CodexEvent, EditFailure, StartOptions } from './api.ts'
import { cleanCatalog, safeEffort, safeModel, type ModelCatalog } from './models.ts'
import { commandEvent } from './commands.ts'
import { editSizeLimit, fitsEdit } from './edit.ts'
import { recordCommand } from './tool-diagnostic.ts'
import { dataUrl, withContext, type Extra, type Image } from './input.ts'
import { lineReader } from './lines.ts'
import { retryReader, TurnWait } from './response-wait.ts'
import { paragraphGap } from './paragraph.ts'
import { CodexQuota, CodexUsage, type Meter, type QuotaSnapshot } from './meter.ts'
type CatalogOptions = Pick<StartOptions, 'binary' | 'cwd' | 'env' | 'testEndpoint' | 'expectedEmail'> & {
  catalogOnly: true
  emit?: never
  environmentId?: never
}

type JsonObject = Record<string, unknown>
type RpcId = number | string
type Pending = {
  method: string
  onReply?: (result: JsonObject) => void
  resolve: (value: JsonObject) => void
  reject: (error: Error) => void
  timer?: NodeJS.Timeout
}
type Turn = {
  wait: TurnWait
  retrying?: boolean
  steering?: (result: JsonObject) => void
  report?: Meter['usage']
  id?: string
  cancelling: boolean
  usageLimited?: boolean
  interruptSent?: boolean
  text: string
  lastItem?: string
  lastMessage?: string
  // 在途命令和压缩只影响等待提示。
  steps: Set<string>
  compactions: Set<string>
  compaction?: string
  // 主任务已经结束，还在等子任务。
  outcome?: CodexEvent
}
type Prompt = Extract<CodexEvent, { type: 'edit' | 'approval' }>
type Approval = { rpcId: RpcId; event: Prompt }
// 同一会话里由模型分派的子任务，对应 Codex 的子线程。
type Child = { name: string; startedAt: number; running: boolean; turn?: string }

// 只有 Codex 确认缺少 ChatGPT 登录或认证失败时才引导登录。
export class CodexError extends Error {}
export class CodexLoginRequired extends CodexError {}

const CATALOG_RPC_TIMEOUT_MS = 30_000
// Codex 会把收到的图片原样回传。
const MAX_FRAME = 32 * 1024 * 1024
const MAX_APPROVALS = 32
const FEATURE_OFF = [
  'features.hooks',
  'features.plugin_hooks',
  'features.plugins',
  'features.apps',
  'features.multi_agent',
  'features.multi_agent_v2',
  'features.js_repl',
  'features.code_mode',
  'features.code_mode_only',
  'features.computer_use',
  'features.memories',
  'orchestrator.mcp.enabled'
]
const missingThread = '中心已没有这份会话。'
const NOT_ALLOWED = '需要在工作机确认的命令，不能申请网络、额外权限或永久授权。'

const ACCESS_TOOL = {
  name: 'get_workstation_access',
  description: '查询当前工作机实际执行权限，不会申请或改变权限。授权可能在本轮内变化。',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  deferLoading: false
}
const EDIT_TOOL = {
  name: 'propose_file_edit',
  description:
    '向工作机提出一次 UTF-8 文本编辑，需用户确认。仅可提供工作区相对路径，before 是文件中恰好出现一次的原文，after 是非空替换内容。before 为空仅能创建不存在的新文件。每段最多 3000 字符。禁止删除文件、覆盖整个已有文件及访问敏感路径。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['path', 'before', 'after'],
    properties: {
      path: { type: 'string', minLength: 1, maxLength: 512 },
      before: { type: 'string', maxLength: 3000 },
      after: { type: 'string', minLength: 1, maxLength: 3000 }
    }
  },
  deferLoading: false
}

const LIVE_EDIT_TOOL = {
  ...EDIT_TOOL,
  description:
    '在工作机项目内编辑普通 UTF-8 文本。即使显示 read-only 也可提交，由工作机核对实时授权。path 为相对路径，before 为唯一匹配的原文，留空仅可新建文件，after 为非空新文本。逐次审批每段限 3000 字符且只能局部替换。完全访问可整篇精确替换，文件和各段最多 1 MiB。禁止敏感路径。',
  inputSchema: {
    ...EDIT_TOOL.inputSchema,
    properties: {
      path: EDIT_TOOL.inputSchema.properties.path,
      before: { type: 'string', maxLength: editSizeLimit },
      after: { type: 'string', minLength: 1, maxLength: editSizeLimit }
    }
  }
}

function validEdit(
  args: unknown,
  live: boolean
): args is { path: string; before: string; after: string } {
  if (!object(args) || Object.keys(args).length !== 3) return false
  const { path, before, after } = args
  if (typeof path !== 'string' || typeof before !== 'string' || typeof after !== 'string') return false
  if (!path || path.length > 512 || !fitsEdit(before, after, live) || !after || before === after)
    return false
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(path + before + after))
    return false
  if (/[:*?"<>|\r\n\t]/.test(path)) return false
  return path
    .split(/[\\/]/)
    .every(
      (part) =>
        part &&
        part.trim() === part &&
        !part.startsWith('.') &&
        !part.endsWith('.') &&
        !/^(?:id_rsa|id_ed25519|credentials?|secrets?|auth|token)(?:\.|$)|\.(?:pem|key|pfx|p12|kdbx|crt)$/i.test(
          part
        )
    )
}

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

// 工作机和登录机的系统可能不同，按工作目录的路径语法检查，而非使用中心的路径规则。
function inRoot(root: string, folder: string, exact = false): boolean {
  const api = /^[a-zA-Z]:[\\/]/.test(root) ? win32 : posix
  if (!api.isAbsolute(root) || !api.isAbsolute(folder) || /[\0\r\n]/.test(folder)) return false
  const relative = api.relative(root, folder)
  return (
    !relative ||
    (!exact && relative !== '..' && !relative.startsWith('..' + api.sep) && !api.isAbsolute(relative))
  )
}

function confirmedWorkspace(
  roots: unknown,
  environments: unknown,
  opts: Pick<StartOptions, 'workspace' | 'environmentId'>,
  resumed: boolean
) {
  if (!Array.isArray(roots)) return false
  // 恢复时不绑定执行环境，首条消息再指定工作机。
  if (resumed)
    return (
      roots.length === 0 &&
      (environments === undefined || (Array.isArray(environments) && !environments.length))
    )

  const matches = (path: unknown) => inRoot(opts.workspace, text(path), true)
  const singleRoot = (list: unknown) => Array.isArray(list) && list.length === 1 && matches(list[0])
  // 顶层只表示中心系统能表示的路径。跨系统时它可能为空，实际绑定见线程环境。
  // 若同时返回两个视图，两者都必须与请求一致。
  if (environments === undefined) return singleRoot(roots)
  if (!Array.isArray(environments) || environments.length !== 1) return false
  const env = environments[0]
  return (
    object(env) &&
    env.environmentId === opts.environmentId &&
    matches(env.cwd) &&
    singleRoot(env.runtimeWorkspaceRoots) &&
    (roots.length === 0 || singleRoot(roots))
  )
}

function errorCode(value: unknown): Code {
  const hint = object(value) ? text(value.message) : ''
  if (object(value) && value.codexErrorInfo === 'usageLimitExceeded') return 'USAGE_LIMIT'
  if (object(value) && value.codexErrorInfo === 'rateLimitExceeded') return 'RATE_LIMIT'
  if (
    /\b(401|unauthori[sz]ed|sign[ -]?in|not logged in|(?:login|authentication) required)\b/i.test(hint)
  )
    return 'AUTH_FAILED'
  if (/\b(403|forbidden)\b/i.test(hint)) return 'PROVIDER_DENIED'
  if (/\b(429|rate[ _-]?limit(?:ed|ing)?)\b/i.test(hint)) return 'RATE_LIMIT'
  if (/\b(usage[ _-]?limit|quota) (?:reached|exceeded)\b/i.test(hint)) return 'USAGE_LIMIT'
  if (/model.*(not found|unsupported|not supported|does not exist)/i.test(hint))
    return 'MODEL_UNAVAILABLE'
  return 'REQUEST_FAILED'
}
function errorMessage(method: string, value: unknown, code = errorCode(value)): string {
  // 不转交错误正文，网关或进程可能在其中回显令牌、路径甚至上游请求。
  if (code === 'AUTH_FAILED') return '中心端 Codex 登录失效，请在中心重新登录。'
  if (code === 'PROVIDER_DENIED') return '服务拒绝了请求，请检查中心授权和模型权限。'
  if (code === 'RATE_LIMIT') return '模型服务暂时限流，请稍后再试。'
  if (code === 'USAGE_LIMIT') return '当前账号的模型用量已达上限。'
  if (code === 'MODEL_UNAVAILABLE') return '中心端不支持所选模型，请尝试默认模型。'
  const hint = object(value) ? text(value.message) : ''
  if (method === 'thread/delete' && /no rollout found|not found/i.test(hint)) return missingThread
  if (method === 'environment/add') return '无法绑定工作机，请检查 Codex 版本和执行器连接。'
  if (method === 'thread/start') return '启动失败，请检查中心与工作机版本、工作目录和沙箱策略。'
  return 'Codex 请求失败（' + method + '），请稍后重试或检查中心版本。'
}

function checkOptions(opts: StartOptions): void {
  if (opts.resume !== undefined && (!opts.persist || !/^[A-Za-z0-9_-]{1,64}$/.test(opts.resume)))
    throw new Error('要恢复的会话无效。')
  if (
    !/^ws:\/\/127\.0\.0\.1:\d{1,5}(?:\/[A-Za-z0-9_/-]*)?$/.test(opts.endpoint) ||
    !opts.token ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(opts.environmentId) ||
    /^(?:local|none)$/i.test(opts.environmentId) ||
    !inRoot(opts.workspace, opts.workspace, true)
  ) {
    throw new Error('执行器配置不合法，已停止连接。')
  }
  if (opts.model.length > 160 || /[\x00-\x20\x7f]/.test(opts.model)) throw new Error('模型名称无效。')
  if (
    opts.testEndpoint !== undefined &&
    !/^http:\/\/127\.0\.0\.1:\d{1,5}(?:\/v1)?\/?$/.test(opts.testEndpoint)
  ) {
    throw new Error('模拟模型仅可使用回环地址。')
  }
}

// 每个工作机会话独享一个进程。仅向插件暴露高层操作，拒绝通过网络转发任意 RPC。
export class CodexSession implements AgentSession {
  private readonly opts: StartOptions | CatalogOptions
  private proc?: ChildProcessWithoutNullStreams
  private closed = false
  private threadId = ''
  private requestNo = 0
  private readonly pending = new Map<number, Pending>()
  private turn?: Turn
  // 依次交给工作机确认，只有第一项正在显示。
  private approvals: Approval[] = []
  private accessQueries = new Map<string, RpcId>()
  private readonly children = new Map<string, Child>()
  // 恢复的会话在第一条消息时才绑定工作机。
  private environments?: JsonObject[]
  private usage = new CodexUsage()
  private readonly quota = new CodexQuota()
  private identityValid = false
  private quotaRead?: Promise<QuotaSnapshot | undefined>
  private accountRevision = 0

  // 进程完全退出后完成，之后才能在别处打开同一份会话。
  readonly exited: Promise<void>
  private exit!: () => void

  constructor(options: StartOptions | CatalogOptions) {
    this.opts = options
    this.exited = new Promise((resolve) => {
      this.exit = resolve
    })
  }

  private emit(event: CodexEvent): void {
    if (!this.closed) this.opts.emit?.(event)
  }

  private async initialize() {
    await this.launch()
    return this.sessionPolicy()
  }

  private async launch() {
    if (this.proc || this.closed) throw new Error('会话已启动或已关闭。')
    const opts = this.opts
    const args = [
      'app-server',
      '--listen',
      'stdio://',
      '-c',
      'notify=[]',
      ...FEATURE_OFF.flatMap((key) => ['-c', key + '=false'])
    ]
    const proc = (this.proc = spawn(opts.binary, args, {
      cwd: opts.cwd,
      env: {
        ...opts.env,
        // tasks 的 turn 上下文用于排除预连接、子任务和上一轮的握手。
        RUST_LOG:
          (opts.env.RUST_LOG || 'warn') +
          ',codex_core::responses_retry=warn,codex_core::tasks=info,codex_api::endpoint::responses_websocket=info',
        CODEX_EXEC_SERVER_URL: 'none'
      },
      shell: false,
      windowsHide: true,
      stdio: 'pipe'
    }))
    proc.stderr.setEncoding('utf8')
    proc.stderr.on(
      'data',
      retryReader(
        (id, attempt, max) => {
          const turn = this.turn
          if (turn?.id === id && !turn.outcome && !turn.cancelling) this.retry(turn, attempt, max)
        },
        (thread, id) => {
          const turn = this.turn
          if (thread === this.threadId && turn?.id === id && !turn.outcome && !turn.cancelling)
            this.reconnected(turn)
        }
      )
    )
    proc.stderr.on('error', () => {})
    proc.stdin.on('error', () => this.fatal('中心端 Codex 输入通道关闭。', 'PROCESS_INPUT'))
    proc.stdout.on('error', () => this.fatal('中心端 Codex 输出通道关闭。', 'PROCESS_OUTPUT'))
    proc.on('error', (error) => {
      this.exit()
      this.fatal('无法启动中心端 Codex，请检查命令路径。', 'PROCESS_START', {
        systemCode: systemCode(error)
      })
    })
    proc.once('exit', (exit, signal) => {
      this.exit()
      this.fatal('中心端 Codex 进程已退出。', 'PROCESS_EXITED', {
        exit: exit ?? undefined,
        signal: signal ?? undefined,
        stoppedBy: 'process'
      })
    })
    const read = lineReader(
      MAX_FRAME,
      (line) => this.read(line),
      (code) => this.trace()?.warn(code)
    )
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', read)
    proc.stdout.once('end', () => {
      const grace = setTimeout(
        () => this.fatal('中心端 Codex 已断开。', 'PROCESS_EXITED', { stoppedBy: 'process' }),
        100
      )
      grace.unref()
    })

    await this.rpc('initialize', {
      clientInfo: { name: 'orca_device_bridge', title: '个人设备桥', version: pluginVersion },
      capabilities: { experimentalApi: true }
    })
    this.write({ method: 'initialized', params: {} })
  }
  // 独立的目录探测不绑定执行器、不创建线程，且不接受任何来自工作机的 RPC 参数。
  async models(): Promise<ModelCatalog> {
    if (!('catalogOnly' in this.opts)) throw Error('当前不是模型探测进程。')
    try {
      const { config } = await this.initialize()
      const rows: unknown[] = []
      let cursor: string | undefined
      const cursors = new Set<string>()
      for (let i = 0; i < 20; i++) {
        const page = await this.rpc('model/list', {
          limit: 100,
          includeHidden: false,
          ...(cursor ? { cursor } : {})
        })
        if (!Array.isArray(page.data)) throw fault('CATALOG_INVALID')
        rows.push(...page.data.slice(0, 100))
        const next = text(page.nextCursor)
        if (!next) break
        if (cursors.has(next) || i === 19) throw fault('CATALOG_INVALID')
        cursors.add(next)
        cursor = next
      }
      if (!rows.length) throw fault('CATALOG_EMPTY')
      try {
        return cleanCatalog({ data: rows, model: config.model, effort: config.model_reasoning_effort })
      } catch {
        throw fault('CATALOG_INVALID')
      }
    } finally {
      this.close()
    }
  }
  // 删除保存在中心的会话，不需要登录。返回已经不存在的会话。
  async forget(ids: readonly string[]): Promise<string[]> {
    if (!('catalogOnly' in this.opts)) throw Error('当前会话不能删除其他会话。')
    const gone: string[] = []
    try {
      await this.launch()
      for (const threadId of ids) {
        try {
          await this.rpc('thread/delete', { threadId })
          gone.push(threadId)
        } catch (e) {
          if (this.closed) break
          if (e instanceof Error && e.message === missingThread) gone.push(threadId)
        }
      }
    } finally {
      this.close()
    }
    return gone
  }

  async start(): Promise<void> {
    const opts = this.opts
    if ('catalogOnly' in opts) throw Error('模型目录查询不允许创建会话。')
    checkOptions(opts)
    try {
      const { provider, mcpServers } = await this.initialize()
      await this.rpc('environment/add', {
        environmentId: opts.environmentId,
        execServerUrl: opts.endpoint,
        authBearerToken: opts.token
      })
      const full = opts.fullAccess === true
      const environments = [
        {
          environmentId: opts.environmentId,
          cwd: opts.workspace,
          runtimeWorkspaceRoots: [opts.workspace]
        }
      ]
      const policy = {
        cwd: opts.cwd,
        ...(full
          ? { sandbox: 'danger-full-access', approvalPolicy: 'never' }
          : { sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' }),
        modelProvider: provider,
        ...(opts.model ? { model: opts.model } : {}),
        developerInstructions: full
          ? '本次会话已在工作机获授权。仅在所选工作机环境执行任务，可用项目命令、apply_patch 和联网查询。仅处理用户请求的内容，避免无关改动。不得读取登录令牌或私钥。'
          : '只在已选工作机目录操作。即使启动时显示 read-only，也可以用 propose_file_edit 在工作机编辑或新建文本。请实际提交并核对工具结果，不要仅凭启动时的沙箱提示判定文件不可写。' +
            (opts.queryAccess
              ? '工作机可在本轮内授权。命令获批后准备修改文件，或准备告知用户权限不足时，先调用 get_workstation_access 核对当前权限。已获完全访问就继续完成任务，无需用户再发消息。只有工作机确认完全访问时才可通过工作机命令写入。'
              : '禁止通过命令写入。') +
            '本轮不要使用 apply_patch。请求被拒绝后不换其他途径重试。子任务没有编辑工具时由主任务提交修改。不要读取密钥、令牌或登录配置。',
        config: { mcp_servers: mcpServers, web_search: full ? 'live' : 'disabled' }
      }
      const confirmed = (reply: JsonObject, resumed: boolean) => {
        return (
          object(reply.thread) &&
          !!text(reply.thread.id) &&
          reply.modelProvider === provider &&
          confirmedWorkspace(reply.runtimeWorkspaceRoots, reply.thread.environments, opts, resumed) &&
          object(reply.sandbox) &&
          (full
            ? reply.sandbox.type === 'dangerFullAccess' && reply.approvalPolicy === 'never'
            : reply.sandbox.type === 'readOnly' &&
              reply.sandbox.networkAccess === false &&
              reply.approvalsReviewer === 'user' &&
              reply.approvalPolicy === 'on-request')
        )
      }
      let reply: JsonObject | undefined
      if (opts.resume) {
        // 会话可能已在中心删除或无法读取，此时照常新建，由工作机补上最近的对话。
        try {
          reply = await this.rpc('thread/resume', {
            ...policy,
            threadId: opts.resume,
            excludeTurns: true
          })
          if (!confirmed(reply, true) || (object(reply.thread) && reply.thread.id !== opts.resume))
            reply = undefined
        } catch (e) {
          if (this.closed) throw e
        }
      }
      const resumed = !!reply
      reply ??= await this.rpc('thread/start', {
        ...policy,
        ephemeral: !opts.persist,
        dynamicTools: full ? [] : opts.queryAccess ? [LIVE_EDIT_TOOL, ACCESS_TOOL] : [EDIT_TOOL],
        environments
      })
      if (!confirmed(reply, resumed) || !object(reply.thread)) {
        throw fault('SESSION_UNCONFIRMED', { mode: 'codex', stage: 'handshake' })
      }
      this.threadId = text(reply.thread.id)
      if (resumed) {
        this.environments = environments
        this.usage = new CodexUsage(true)
      }
      this.emit({
        type: 'ready',
        model: text(reply.model) || opts.model,
        ...(opts.persist && { thread: this.threadId, resumed }),
        ...(opts.nativeControls && safeEffort(reply.reasoningEffort)
          ? { effort: reply.reasoningEffort }
          : {}),
        ...(full ? { fullAccess: true } : {})
      })
    } catch (error) {
      this.close()
      if (error instanceof Fault || (error instanceof Error && !('code' in error))) throw error
      throw fault('PROCESS_START', { systemCode: systemCode(error) })
    }
  }

  private async sessionPolicy() {
    const { testEndpoint, expectedEmail } = this.opts
    if (!testEndpoint || expectedEmail !== undefined) {
      const current = await this.rpc('account/read', { refreshToken: false })
      if (current.account !== null && (!object(current.account) || !text(current.account.type))) {
        throw fault('CODEX_ACCOUNT_INVALID', { mode: 'codex', stage: 'auth' })
      }
      if (!object(current.account) || current.account.type !== 'chatgpt') {
        // 系统未登录时中心还需核对 Orca 账号查询是否成功，不能抢先写入首因。
        throw new CodexLoginRequired('请先在中心端用 ChatGPT 登录 Codex。本插件不使用 API Key。')
      }
      if (expectedEmail !== undefined) {
        const expected = text(expectedEmail).toLowerCase()
        if (
          !/^[^\s@]+@[^\s@]+$/.test(expected) ||
          text(current.account.email).toLowerCase() !== expected
        ) {
          throw fault('CODEX_ACCOUNT_MISMATCH', { mode: 'codex', stage: 'auth' })
        }
      }
      this.identityValid = this.quota.verify(current)
    }
    // 配置表只在中心进程内取名，禁用逐项合并的 MCP。仅显式隔离测试才校验模拟地址。
    const { config } = await this.rpc('config/read', { includeLayers: false })
    if (!object(config)) throw fault('CODEX_CONFIG_INVALID', { mode: 'codex', stage: 'handshake' })
    const provider = text(config.model_provider) || 'openai'
    if (testEndpoint) {
      const p = object(config.model_providers) && config.model_providers[provider]
      if (provider === 'openai' || !object(p) || p.base_url !== testEndpoint) {
        throw new Error('模拟服务未绑定到预期的本地地址。')
      }
    } else if (provider !== 'openai') {
      throw fault('CODEX_PROVIDER', { mode: 'codex', stage: 'handshake' })
    }
    const mcpServers = Object.fromEntries(
      Object.keys(object(config.mcp_servers) ? config.mcp_servers : {}).map((key) => [
        key,
        { enabled: false }
      ])
    )
    return { provider, mcpServers, config }
  }

  private write(value: JsonObject): void {
    if (this.closed || !this.proc?.stdin.writable) throw new Error('Codex 会话已关闭。')
    this.proc.stdin.write(JSON.stringify(value) + '\n')
  }

  // 只由中心策略在真正需要时调用。余额接口失败不使现有聊天线程失效。
  async readQuota(): Promise<QuotaSnapshot | undefined> {
    if (this.closed || !this.threadId || 'catalogOnly' in this.opts) return
    if (this.quotaRead) return this.quotaRead
    const revision = this.accountRevision
    this.quotaRead = (async () => {
      if (!this.identityValid) {
        const current = await this.rpc('account/read', { refreshToken: false }, 1500)
        if (this.closed || revision !== this.accountRevision || !this.quota.verify(current)) return
        this.identityValid = true
      }
      const result = await this.rpc(
        'account/rateLimits/read',
        {
          threadId: this.threadId,
          excludeResetCreditDetails: true
        },
        4000
      )
      if (!this.closed && revision === this.accountRevision) return this.quota.snapshot(result)
    })()
      .catch(() => undefined)
      .finally(() => {
        this.quotaRead = undefined
      })
    return this.quotaRead
  }

  private rpc(method: string, params: JsonObject, softTimeout?: number): Promise<JsonObject> {
    return new Promise((resolve, reject) => {
      const id = ++this.requestNo
      // 目录查询和额度探测有各自的操作期限。会话 RPC 一直等到 Codex 答复。
      const timeout = softTimeout ?? ('catalogOnly' in this.opts ? CATALOG_RPC_TIMEOUT_MS : undefined)
      const timer =
        timeout === undefined
          ? undefined
          : setTimeout(() => {
              if (this.pending.delete(id))
                reject(
                  softTimeout
                    ? new Error('中心额度读取超时。')
                    : fault('TIMEOUT', { stoppedBy: 'timeout' })
                )
            }, timeout)
      const onReply = method === 'turn/steer' ? this.turn?.steering : undefined
      this.pending.set(id, {
        method,
        resolve,
        reject,
        timer,
        onReply
      })
      try {
        this.write({ id, method, params })
      } catch {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(fault('PROCESS_INPUT', { mode: 'codex', stage: 'rpc' }))
      }
    })
  }

  private read(line: string): void {
    if (this.closed) return
    const msg: unknown = JSON.parse(line)
    if (!object(msg)) throw new Error()
    if (typeof msg.method === 'string') {
      const params = object(msg.params) ? msg.params : {}
      if (typeof msg.id === 'string' || typeof msg.id === 'number')
        this.serverRequest(msg.id, msg.method, params)
      else this.notify(msg.method, params)
    } else if (typeof msg.id === 'number') {
      const req = this.pending.get(msg.id)
      if (!req) return
      clearTimeout(req.timer)
      this.pending.delete(msg.id)
      if (msg.error || !object(msg.result)) {
        const code = errorCode(msg.error)
        if (
          req.method === 'initialize' ||
          req.method === 'account/read' ||
          req.method === 'config/read'
        ) {
          const step =
            req.method === 'initialize'
              ? 'CODEX_INITIALIZE'
              : req.method === 'account/read'
                ? 'CODEX_ACCOUNT_FAILED'
                : 'CODEX_CONFIG_FAILED'
          req.reject(
            code === 'AUTH_FAILED'
              ? new CodexLoginRequired(errorMessage(req.method, msg.error, code))
              : fault(code === 'REQUEST_FAILED' ? step : code, { mode: 'codex', stage: 'rpc' })
          )
          return
        }
        if (
          req.method === 'turn/start' ||
          req.method === 'thread/start' ||
          req.method === 'environment/add'
        )
          this.trace()?.fail(req.method === 'environment/add' ? 'EXECUTOR_FAILED' : code, {
            stage: 'rpc',
            mode: 'codex',
            stoppedBy: 'provider'
          })
        const message = errorMessage(req.method, msg.error, code)
        req.reject(
          code === 'AUTH_FAILED'
            ? new CodexLoginRequired(message)
            : 'catalogOnly' in this.opts && req.method !== 'thread/delete'
              ? fault(code)
              : new CodexError(message)
        )
      } else {
        // 通知可能与应答同批到达，不能等到 await 恢复后才登记本轮。
        if (req.method === 'turn/start' && this.turn && !this.turn.id && object(msg.result.turn)) {
          this.bindTurn(this.turn, text(msg.result.turn.id))
        }
        req.onReply?.(msg.result)
        req.resolve(msg.result)
      }
    }
  }

  private bindTurn(turn: Turn, id: string) {
    this.trace()?.note({ mode: 'codex', stage: 'stream', last: 'turn', delivered: true })
    turn.id = id
    if (!('catalogOnly' in this.opts) && this.opts.meter) this.usage.bind(id, turn.report)
    if (id && !turn.cancelling && !('catalogOnly' in this.opts)) this.opts.onSteerReady?.()
  }

  steer(message: string, images: Image[], accepted: () => void, deferred: () => void) {
    const turn = this.turn
    if (!turn?.id || this.closed || turn.cancelling || turn.outcome || turn.compaction || turn.steering)
      return false
    const confirm = (result: JsonObject) => {
      if (this.turn !== turn || turn.cancelling || turn.steering !== confirm) return
      if (result.turnId !== turn.id) this.trace()?.warn('SESSION_MISMATCH')
      turn.steering = undefined
      turn.text = ''
      turn.lastMessage = undefined
      turn.lastItem = undefined
      accepted()
      this.conclude(turn)
    }
    turn.steering = confirm
    void this.rpc('turn/steer', {
      threadId: this.threadId,
      expectedTurnId: turn.id,
      clientUserMessageId: randomUUID(),
      input: [
        { type: 'text', text: message },
        ...images.map((image) => ({ type: 'image', url: dataUrl(image) }))
      ]
    }).then(confirm, () => {
      if (this.turn !== turn || turn.steering !== confirm || turn.cancelling) return
      turn.steering = undefined
      deferred()
      this.conclude(turn)
    })
    return true
  }

  async send(
    prompt: string,
    effort?: string,
    model?: string,
    { images = [], context, responseWait }: Extra = {}
  ): Promise<void> {
    if (model !== undefined && (!safeModel(model) || !model)) throw Error('模型名称无效。')
    if (effort !== undefined && !safeEffort(effort)) throw Error('无效的推理强度。')
    if (this.closed || !this.threadId) throw new Error('请先建立会话。')
    if (this.turn) throw new Error('本轮仍在进行。')
    if (!prompt.trim()) throw new Error('消息为空。')
    const current: Turn = {
      wait: new TurnWait(responseWait ? (event) => this.emit(event) : undefined),
      text: '',
      cancelling: false,
      steps: new Set(),
      compactions: new Set(),
      report: 'catalogOnly' in this.opts ? undefined : this.opts.meter?.bindUsage?.()
    }
    this.turn = current
    try {
      const result = await this.rpc('turn/start', {
        threadId: this.threadId,
        input: [
          { type: 'text', text: withContext(prompt, context) },
          ...images.map((image) => ({ type: 'image', url: dataUrl(image) }))
        ],
        ...(effort ? { effort } : {}),
        ...(model ? { model } : {}),
        ...(this.environments && { environments: this.environments })
      })
      this.environments = undefined
      if (this.turn !== current) return
      // 正常情况下应答到达时已经登记。编号不同时以应答为准。
      const id = object(result.turn) ? text(result.turn.id) : ''
      if (id && current.id !== id) this.bindTurn(current, id)
      if (current.cancelling && current.id) this.interrupt(current)
    } catch (error) {
      if (this.turn === current) this.finish()
      throw error
    }
  }

  private updateWait(turn: Turn) {
    if (
      turn.steps.size ||
      turn.compaction ||
      turn.cancelling ||
      turn.outcome ||
      this.approvals.length ||
      this.accessQueries.size
    )
      turn.wait.tool()
    else turn.wait.result()
  }

  private retry(turn: Turn, attempt?: number, max?: number) {
    turn.retrying = true
    this.trace()?.note({ last: 'retry', connection: 'retrying' })
    this.trace()?.step?.('retrying')
    turn.wait.retry(attempt, max)
  }

  private reconnected(turn: Turn) {
    if (!turn.retrying) return
    turn.retrying = false
    this.trace()?.note({ connection: 'reconnected' })
    this.trace()?.step?.('reconnected')
    turn.wait.retryEnd()
  }

  // 只更新界面和重试诊断。
  private track(turn: Turn, method: string, p: JsonObject) {
    if (turn.cancelling) return
    const main = p.threadId === this.threadId
    if (method === 'error' && p.willRetry === true && main) {
      // app-server 和 stderr 可能先后报告同一次重试。只认 CLI 自身的完整计数格式。
      const counts = object(p.error) && /^Reconnecting\.\.\. (\d+)\/(\d+)$/.exec(text(p.error.message))
      if (counts) this.retry(turn, Number(counts[1]), Number(counts[2]))
      else this.retry(turn)
    }
    if (
      main &&
      turn.retrying &&
      ((method === 'item/agentMessage/delta' && text(p.delta).trim()) ||
        (method === 'item/started' &&
          object(p.item) &&
          ['commandExecution', 'agentMessage', 'reasoning'].includes(text(p.item.type))) ||
        (method === 'turn/completed' && object(p.turn) && p.turn.status === 'completed'))
    ) {
      this.reconnected(turn)
    }
    if (method === 'item/agentMessage/delta' && text(p.delta).trim() && !turn.steps.size)
      this.updateWait(turn)
    if (!object(p.item) || !text(p.item.id)) return
    const key = text(p.threadId) + '/' + text(p.item.id)
    const start = method === 'item/started'
    const end = method === 'item/completed'
    if (p.item.type === 'commandExecution') {
      if (start && !turn.steps.has(key)) {
        turn.steps.add(key)
        if (turn.steps.size === 1) this.updateWait(turn)
      }
      if (end && turn.steps.delete(key) && !turn.steps.size) this.updateWait(turn)
    }
    if (p.threadId !== this.threadId || p.item.type !== 'contextCompaction') return
    if (start && !turn.compaction && !turn.compactions.has(key)) {
      turn.compactions.add(key)
      turn.compaction = key
      if (!turn.steps.size) this.updateWait(turn)
      this.emit({
        type: 'compaction',
        phase: 'started',
        sequence: turn.compactions.size
      })
    } else if (
      end &&
      turn.compaction === key &&
      (p.item.status === undefined || p.item.status === 'completed')
    ) {
      turn.compaction = undefined
      if (!turn.steps.size) this.updateWait(turn)
      this.emit({
        type: 'compaction',
        phase: 'completed',
        sequence: turn.compactions.size
      })
    }
  }

  private child(id: string, name = ''): Child {
    let child = this.children.get(id)
    if (!child) {
      child = { name: name || '子任务', startedAt: Date.now(), running: false }
      this.children.set(id, child)
    } else if (name) child.name = name
    return child
  }

  // 只登记由本轮主任务分派的线程，其他线程的事件和审批一律不认。
  private childEvent(turn: Turn, id: string, method: string, p: JsonObject): void {
    const known = this.children.get(id)
    if (method === 'turn/started' && object(p.turn)) {
      if (!turn.id || !text(p.turn.id)) return
      if (p.turn.rootTurnId !== turn.id && (!known || p.turn.rootTurnId != null)) return
      const child = this.child(id)
      child.turn = text(p.turn.id)
      this.begin(child)
      if (turn.cancelling) this.interruptChild(id, child)
      return
    }
    if (!known) return
    const incoming = object(p.turn) ? text(p.turn.id) : text(p.turnId)
    if (method === 'thread/tokenUsage/updated') {
      const report = turn.report ?? ('catalogOnly' in this.opts ? undefined : this.opts.meter?.usage)
      if (report) this.usage.child(id, p.tokenUsage, report)
      return
    }
    if (!known.turn || known.turn !== incoming) return
    this.track(turn, method, p)
    if (method === 'error' && p.willRetry === false) return this.recordLimit(turn, p.error)
    if (method === 'turn/completed' && object(p.turn)) {
      const { status } = p.turn
      if (status === 'failed') {
        this.recordLimit(turn, p.turn.error)
        if (!turn.cancelling)
          this.trace()?.warn(
            object(p.turn.error) && p.turn.error.codexErrorInfo === 'usageLimitExceeded'
              ? 'USAGE_LIMIT'
              : errorCode(p.turn.error),
            { stage: 'rpc', last: 'child', stoppedBy: 'provider' }
          )
      }
      return this.settleChild(
        turn,
        id,
        known,
        status === 'completed' ? 'completed' : status === 'interrupted' ? 'aborted' : 'failed'
      )
    }
    if (!turn.cancelling) this.itemEvent(turn, method, p)
  }

  private begin(child: Child) {
    if (child.running) return
    child.running = true
    child.startedAt = Date.now()
    this.roster('子任务 ' + child.name + ' 已开始。')
  }

  private settleChild(turn: Turn, id: string, child: Child, result: 'completed' | 'failed' | 'aborted') {
    child.running = false
    child.turn = undefined
    const wasExecuting = turn.steps.size > 0
    for (const key of turn.steps) if (key.startsWith(id + '/')) turn.steps.delete(key)
    if (wasExecuting && !turn.steps.size) this.updateWait(turn)
    const word = { completed: '已完成', failed: '失败', aborted: '已停止' }[result]
    this.roster('子任务 ' + child.name + ' ' + word + '。', { [id]: result })
    this.conclude(turn)
  }

  // 旧版工作机不认识名册，只给出文字说明。
  private roster(note: string, ended: Record<string, 'completed' | 'failed' | 'aborted'> = {}) {
    if ('catalogOnly' in this.opts) return
    if (!this.opts.persist) return this.emit({ type: 'tool', text: note })
    this.emit({
      type: 'agents',
      running: [...this.children]
        .filter(([, child]) => child.running)
        .map(([id, { name, startedAt }]) => ({ id, name, startedAt })),
      ended
    })
  }

  // 主任务可能先结束，子任务仍在工作机上执行。全部停下后才算本轮完成。
  private conclude(turn: Turn) {
    if (this.turn !== turn || !turn.outcome) return
    if (turn.steering && !turn.cancelling) return
    if ([...this.children.values()].some((child) => child.running)) return
    const outcome = turn.outcome
    this.finish()
    this.emit(outcome)
  }

  // app-server 的 error 和 turn/completed 可能携带同一个 TurnError。
  // 只认明确的用量上限。速率限制、网关错误正文和模型输出均不能触发切换。
  private recordLimit(turn: Turn, error: unknown): void {
    if (turn.cancelling || turn.usageLimited || 'catalogOnly' in this.opts) return
    if (!object(error) || error.codexErrorInfo !== 'usageLimitExceeded') return
    turn.usageLimited = true
    try {
      this.opts.onLimited?.()
    } catch {
      // 中心记录失败不影响本轮正常收尾。
    }
  }

  private notify(method: string, p: JsonObject): void {
    const meter = 'catalogOnly' in this.opts ? undefined : this.opts.meter
    if (method === 'account/updated') {
      this.identityValid = false
      this.accountRevision++
      this.quota.invalidate()
      meter?.invalidateQuota?.()
      return
    }
    if (method === 'account/rateLimits/updated') {
      if (!meter || !this.identityValid) return
      const snapshot = this.quota.snapshot(p, true)
      if (snapshot) meter.quota(snapshot)
      return
    }
    if (method === 'environment/disconnected' && p.environmentId === this.opts.environmentId)
      return this.fatal('工作机已断开。', 'EXECUTOR_FAILED', { stoppedBy: 'peer' })
    if (!this.threadId || typeof p.threadId !== 'string') return
    if (p.threadId !== this.threadId) {
      if (this.turn) this.childEvent(this.turn, p.threadId, method, p)
      return
    }
    if (method === 'thread/closed') return this.fatal('中心会话已断开。', 'SESSION_CLOSED')
    const turn = this.turn
    const incoming = object(p.turn) ? text(p.turn.id) : text(p.turnId)
    if (method === 'thread/tokenUsage/updated' && meter) {
      const id = text(p.turnId)
      this.usage.update(id, p.tokenUsage, turn?.id === id ? meter.usage : undefined)
      return
    }
    if (!turn) return
    if (method === 'turn/started' && !turn.id) this.bindTurn(turn, incoming)
    if (!turn.id || turn.id !== incoming || turn.outcome) return
    this.track(turn, method, p)
    if (method === 'error' && p.willRetry === false && p.turnId === turn.id)
      return this.recordLimit(turn, p.error)
    if (method === 'turn/completed' && object(p.turn)) {
      turn.wait.tool()
      if (p.turn.status === 'failed') this.recordLimit(turn, p.turn.error)
      if (turn.cancelling || p.turn.status === 'interrupted') {
        turn.outcome = { type: 'failure', text: '本轮已取消。' }
      } else if (p.turn.status === 'completed') {
        turn.outcome = { type: 'complete', text: turn.lastMessage || turn.text }
      } else {
        this.trace()?.fail(turn.usageLimited ? 'USAGE_LIMIT' : errorCode(p.turn.error), {
          stoppedBy: 'provider',
          last: 'error',
          canContinue: true
        })
        turn.outcome = {
          type: 'failure',
          ...(turn.usageLimited && { reason: 'usageLimitExceeded' as const }),
          text: turn.usageLimited
            ? '中心当前账号的 Codex 用量已达上限。'
            : errorMessage('turn', p.turn.error)
        }
      }
      this.conclude(turn)
      return
    }
    if (turn.cancelling) return
    if (method === 'item/agentMessage/delta' && typeof p.delta === 'string' && p.delta) {
      const item = text(p.itemId)
      let gap = ''
      if (turn.lastItem !== item) {
        // Pi 把整轮增量显示在一起。间隔只用于流式显示，结算仍返回最后一条消息。
        gap = paragraphGap(turn.text, p.delta)
        turn.text = ''
        turn.lastMessage = undefined
        turn.lastItem = item
      }
      turn.text += p.delta
      this.trace()?.note({ last: 'delta' })
      this.emit({ type: 'delta', text: gap + p.delta })
    }
    if (method === 'item/completed' && object(p.item)) {
      const { type, text: message } = p.item
      if (type === 'agentMessage' && typeof message === 'string') turn.lastMessage = message
    }
    this.itemEvent(turn, method, p)
  }

  // 主任务和子任务共有的事件：执行的命令，以及分派出去的子任务。
  private itemEvent(turn: Turn, method: string, p: JsonObject): void {
    if (object(p.item) && p.item.type === 'subAgentActivity') {
      const { kind, agentThreadId: id, agentPath } = p.item
      if (typeof id !== 'string' || !id || id === this.threadId) return
      const child = this.child(id, text(agentPath).split('/').at(-1)?.slice(0, 80))
      if (kind === 'started' && method === 'item/started') this.begin(child)
      // 没有收到它的回合通知时，以主任务看到的结果为准。
      else if ((kind === 'completed' || kind === 'interrupted') && child.running && !child.turn)
        this.settleChild(turn, id, child, kind === 'completed' ? 'completed' : 'aborted')
      return
    }
    if (
      (method === 'item/started' || method === 'item/completed') &&
      object(p.item) &&
      p.item.type === 'commandExecution' &&
      !('catalogOnly' in this.opts) &&
      this.opts.nativeControls
    ) {
      const it = p.item
      const cwd = text(it.cwd)
      if (!inRoot(this.opts.workspace, cwd)) return
      const command = commandEvent({
        type: 'command',
        id: it.id,
        cwd,
        text: it.command,
        status: method === 'item/started' ? 'inProgress' : it.status,
        output: it.aggregatedOutput,
        durationMs: it.durationMs,
        exitCode: it.exitCode
      })
      if (command) {
        recordCommand(this.trace(), command)
        this.emit(command)
      }
      return
    }
    if (method === 'item/completed' && object(p.item)) {
      const item = p.item
      if (item.type === 'commandExecution') {
        const outcome =
          item.status === 'completed'
            ? '命令已完成'
            : item.status === 'declined'
              ? '命令已拒绝'
              : '命令执行失败'
        const code = typeof item.exitCode === 'number' ? ' · 退出码 ' + item.exitCode : ''
        this.emit({ type: 'tool', text: outcome + code })
      }
    }
  }

  private serverRequest(id: RpcId, method: string, p: JsonObject): void {
    if ('catalogOnly' in this.opts) {
      this.write({ id, error: { code: -32601, message: '查询模型时不能执行工具。' } })
      return
    }
    if (method === 'item/tool/call') {
      const args = p.arguments
      const valid =
        !this.opts.fullAccess &&
        this.approvals.length + this.accessQueries.size < MAX_APPROVALS &&
        this.current(p) &&
        (p.environmentId == null || p.environmentId === this.opts.environmentId) &&
        !p.namespace
      if (
        valid &&
        p.tool === ACCESS_TOOL.name &&
        this.opts.queryAccess &&
        object(args) &&
        !Object.keys(args).length
      ) {
        const query = randomUUID()
        this.turn?.wait.tool()
        this.accessQueries.set(query, id)
        this.opts.queryAccess(query)
      } else if (valid && p.tool === EDIT_TOOL.name && validEdit(args, !!this.opts.queryAccess)) {
        this.prompt(id, {
          type: 'edit',
          id: randomUUID(),
          path: args.path,
          before: args.before,
          after: args.after
        })
      } else {
        this.trace()?.warn('TOOL_DENIED', {
          stage: 'tool',
          tool: p.tool === EDIT_TOOL.name ? 'edit' : 'other',
          toolPhase: 'denied',
          toolReason: p.tool === EDIT_TOOL.name ? 'invalid_approval' : 'unknown_tool',
          stoppedBy: 'policy',
          confirmed: false
        })
        if (p.tool === ACCESS_TOOL.name) this.toolResult(id, false, '无法核对工作机权限，未更改权限。')
        else this.editResult(id, false, 'invalid_request')
      }
      return
    }
    // 该版本的文件补丁审批缺少执行环境标识，无法证明落点，必须拒绝。
    if (method === 'item/fileChange/requestApproval') {
      this.trace()?.warn('TOOL_DENIED', {
        stage: 'approval',
        tool: 'apply_patch',
        toolPhase: 'denied',
        toolReason: 'policy',
        stoppedBy: 'policy',
        confirmed: false
      })
      this.write({ id, result: { decision: 'decline' } })
      this.emit({
        type: 'tool',
        text: this.opts.fullAccess
          ? '文件补丁仍要求额外授权，已拒绝。请检查主机策略。'
          : '已拒绝无法核对执行设备的文件补丁。请使用 propose_file_edit 提交编辑。'
      })
      return
    }
    if (method !== 'item/commandExecution/requestApproval') {
      this.write({ id, error: { code: -32601, message: '此会话不允许该请求。' } })
      return
    }
    const turn = this.turn
    const command = text(p.command)
    const cwd = text(p.cwd)
    const valid =
      !this.opts.fullAccess &&
      this.current(p) &&
      p.environmentId === this.opts.environmentId &&
      inRoot(this.opts.workspace, cwd) &&
      (p.kind == null || p.kind === 'command' || p.kind === 'humanCommand') &&
      !p.networkApprovalContext &&
      !p.additionalPermissions &&
      !p.grantRoot &&
      (p.availableDecisions == null ||
        (Array.isArray(p.availableDecisions) && p.availableDecisions.includes('accept'))) &&
      command.trim() &&
      command.length <= 8192 &&
      !/[\0\x1b\u202A-\u202E\u2066-\u2069]/.test(command)
    if (!valid || this.approvals.length >= MAX_APPROVALS) {
      this.trace()?.warn('TOOL_DENIED', {
        stage: 'approval',
        tool: 'shell',
        toolPhase: 'denied',
        toolReason: valid ? 'limit_exceeded' : 'invalid_approval',
        stoppedBy: 'policy',
        confirmed: false
      })
      this.write({ id, result: { decision: 'decline' } })
      if (turn)
        this.emit({
          type: 'tool',
          text: this.opts.fullAccess
            ? '本次操作要求额外权限，已按主机策略拒绝。'
            : valid
              ? '等待确认的命令过多，已拒绝新的请求。'
              : p.networkApprovalContext || p.additionalPermissions
                ? '逐次审批模式限制联网及额外权限。若要使用 GitHub 等网络服务，请在工作机开启完全访问。'
                : NOT_ALLOWED
        })
      return
    }
    this.prompt(id, {
      type: 'approval',
      id: randomUUID(),
      command,
      cwd,
      reason: text(p.reason).slice(0, 512)
    })
  }

  accessResult(query: string, fullAccess: boolean): void {
    const id = this.accessQueries.get(query)
    if (id === undefined || !this.turn || this.turn.cancelling) return
    this.accessQueries.delete(query)
    const message = fullAccess
      ? '工作机当前已获完全访问，本轮立即生效。可用 propose_file_edit 编辑项目文件，包括整篇精确替换，也可在工作机执行写入命令。'
      : '工作机当前逐次审批。请用 propose_file_edit 提交局部编辑，等待工作机确认。不可通过命令写入。'
    this.toolResult(id, true, message)
    this.updateWait(this.turn)
  }

  private toolResult(id: RpcId, success: boolean, message: string): void {
    this.write({ id, result: { success, contentItems: [{ type: 'inputText', text: message }] } })
  }

  private editResult(id: RpcId, success: boolean, failure?: EditFailure): void {
    const reasons: Record<EditFailure, string> = {
      preview_limit:
        '未写入。逐次审批只允许局部替换，原文和新文各限 3000 字符。请用 propose_file_edit 提交较小的修改。',
      invalid_request: '未写入。请核对项目相对路径、原文是否唯一匹配、文件类型和大小。',
      conflict: '未写入。文件已变化或无法写入，请重新核对目标文件。',
      permission_denied: '未写入。工作机操作系统拒绝访问，请检查文件和父目录的写权限。'
    }
    this.toolResult(
      id,
      success,
      success
        ? '工作机已批准并完成本次文本写入。'
        : failure
          ? reasons[failure]
          : '工作机拒绝或无法完成此次编辑。不得改用命令写入。'
    )
  }

  // 请求来自本轮的主任务，或由它分派且仍在进行的子任务。
  private current(p: JsonObject): boolean {
    const turn = this.turn
    if (!turn?.id || turn.cancelling) return false
    if (p.threadId === this.threadId) return p.turnId === turn.id && !turn.outcome
    const child = this.children.get(text(p.threadId))
    return !!child?.turn && child.turn === p.turnId
  }

  // 子任务会同时提出请求，逐个显示。等待时间从显示时算起。
  private prompt(rpcId: RpcId, event: Prompt): void {
    this.turn?.wait.tool()
    this.approvals.push({ rpcId, event })
    if (this.approvals.length === 1) this.show()
  }

  private show(): void {
    const next = this.approvals[0]
    if (!next) return
    this.emit(next.event)
  }

  approve(id: string, accept: boolean, editFailure?: EditFailure): void {
    const [approval] = this.approvals
    if (this.closed || !approval || !this.turn || approval.event.id !== id)
      throw new Error('审批已失效。')
    this.approvals.shift()
    if (approval.event.type === 'edit') this.editResult(approval.rpcId, accept === true, editFailure)
    else this.write({ id: approval.rpcId, result: { decision: accept === true ? 'accept' : 'decline' } })
    this.show()
    this.updateWait(this.turn)
  }

  cancel(): void {
    const turn = this.turn
    if (!turn || turn.cancelling || this.closed) return
    turn.cancelling = true
    turn.wait.tool()
    for (const id of this.accessQueries.values())
      this.write({ id, result: { success: false, contentItems: [] } })
    this.accessQueries.clear()
    for (const { rpcId, event } of this.approvals.splice(0)) {
      if (event.type === 'edit') this.editResult(rpcId, false)
      else this.write({ id: rpcId, result: { decision: 'cancel' } })
    }
    // 主任务已经结束时只需停下子任务。
    if (turn.outcome) turn.outcome = { type: 'failure', text: '本轮已取消。' }
    else if (turn.id) this.interrupt(turn)
    this.interruptChildren()
    if (turn.outcome) this.conclude(turn)
  }

  private interrupt(turn: Turn): void {
    if (turn.interruptSent) return
    turn.interruptSent = true
    // 中断失败时本轮仍在进行，以 Codex 之后报告的结果为准。
    void this.rpc('turn/interrupt', { threadId: this.threadId, turnId: turn.id }).catch(() => {
      if (this.turn === turn) this.trace()?.warn('REQUEST_FAILED')
    })
  }

  // 主任务停止后，Codex 不会自动停下已分派的子任务。
  private interruptChildren(): void {
    for (const [id, child] of this.children) if (child.turn) this.interruptChild(id, child)
  }

  private interruptChild(threadId: string, child: Child): void {
    const { turn: turnId } = child
    if (!turnId) return
    void this.rpc('turn/interrupt', { threadId, turnId }).catch(() => {
      // 子任务恰好已经结束。没有收到结束通知时在这里收尾，避免一直等待。
      if (this.turn && child.turn === turnId) this.settleChild(this.turn, threadId, child, 'aborted')
    })
  }

  private finish(): void {
    this.turn?.wait.close()
    this.approvals = []
    this.accessQueries.clear()
    this.turn = undefined
  }

  private trace() {
    return 'catalogOnly' in this.opts ? undefined : this.opts.trace?.()
  }
  private fatal(reason: string, code: Code, details: Details = {}): void {
    if (this.closed) return
    this.trace()?.fail(code, { mode: 'codex', canContinue: false, stoppedBy: 'plugin', ...details })
    const started = !!this.threadId
    this.close(reason, 'catalogOnly' in this.opts ? fault(code, details) : new CodexError(reason))
    if (started) {
      try {
        this.opts.emit?.({ type: 'closed', text: reason }, code)
      } catch {
        /* 通道已关闭。 */
      }
    }
  }

  close(reason = '中心会话已关闭。', failure?: Error): void {
    if (this.closed) return
    this.closed = true
    this.finish()
    this.children.clear()
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer)
      reject(failure ?? new Error(reason))
    }
    this.pending.clear()
    const child = this.proc
    if (!child?.pid) this.exit()
    else if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end()
      const force = setTimeout(() => child.kill('SIGKILL'), 1_000)
      force.unref()
      child.once('exit', () => clearTimeout(force))
    }
  }
}
