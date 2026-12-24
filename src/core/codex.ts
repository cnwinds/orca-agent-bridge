import { pluginVersion } from './version.ts'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { posix, win32 } from 'node:path'
import type { AgentSession, CodexEvent, StartOptions } from './api.ts'
import { cleanCatalog, safeEffort, safeModel, type ModelCatalog } from './models.ts'
import { commandEvent } from './commands.ts'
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
  resolve: (value: JsonObject) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}
type Turn = {
  report?: Meter['usage']
  id?: string
  cancelling: boolean
  usageLimited?: boolean
  interruptSent?: boolean
  text: string
  lastItem?: string
  lastMessage?: string
}
type Approval = { id: string; rpcId: RpcId; timer: NodeJS.Timeout; kind: 'edit' | 'command' }

const RPC_TIMEOUT_MS = 30_000
const APPROVAL_TIMEOUT_MS = 3 * 60_000
const IDLE_TIMEOUT_MS = 10 * 60_000
const MAX_FRAME_BYTES = 8 * 1024 * 1024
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
const NOT_ALLOWED = '需要在工作机确认的命令，不能申请网络、额外权限或永久授权。'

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

function validEdit(args: unknown): args is { path: string; before: string; after: string } {
  if (!object(args) || Object.keys(args).length !== 3) return false
  const { path, before, after } = args
  if (typeof path !== 'string' || typeof before !== 'string' || typeof after !== 'string') return false
  if (
    !path ||
    path.length > 512 ||
    before.length > 3000 ||
    after.length > 3000 ||
    !after ||
    before === after
  )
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

function errorMessage(method: string, value: unknown): string {
  // 不转交错误正文，网关或进程可能在其中回显令牌、路径甚至上游请求。
  const hint = object(value) ? text(value.message) : ''
  if (/401|unauthori[sz]ed|sign.?in|login required/i.test(hint))
    return '中心端 Codex 登录失效，请在中心重新登录。'
  if (/403|forbidden/i.test(hint)) return '服务拒绝了请求，请检查中心授权和模型权限。'
  if (/429|rate.limit|usage.limit|quota/i.test(hint)) return '模型额度或速率受限，请稍后再试。'
  if (/model.*(not found|unsupported|not supported|does not exist)/i.test(hint))
    return '中心端不支持所选模型，请尝试默认模型。'
  if (method === 'environment/add') return '无法绑定工作机，请检查 Codex 版本和执行器连接。'
  if (method === 'thread/start') return '启动失败，请检查中心与工作机版本、工作目录和沙箱策略。'
  return 'Codex 请求失败（' + method + '），请在中心检查登录与版本。'
}

function checkOptions(opts: StartOptions): void {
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
  private child?: ChildProcessWithoutNullStreams
  private closed = false
  private threadId = ''
  private requestNo = 0
  private readonly pending = new Map<number, Pending>()
  private turn?: Turn
  private approval?: Approval
  private idle?: NodeJS.Timeout
  private buffer = ''
  private readonly usage = new CodexUsage()
  private readonly quota = new CodexQuota()
  private identityValid = false
  private quotaRead?: Promise<QuotaSnapshot | undefined>
  private accountRevision = 0

  constructor(options: StartOptions | CatalogOptions) {
    this.opts = options
  }

  private emit(event: CodexEvent): void {
    if (this.closed) return
    try {
      this.opts.emit?.(event)
    } catch {
      this.close()
    }
  }

  private async initialize() {
    if (this.child || this.closed) throw new Error('会话已启动或已关闭。')
    const opts = this.opts
    const args = [
      'app-server',
      '--listen',
      'stdio://',
      '-c',
      'notify=[]',
      ...FEATURE_OFF.flatMap((key) => ['-c', key + '=false'])
    ]
    const proc = (this.child = spawn(opts.binary, args, {
      cwd: opts.cwd,
      env: { ...opts.env, CODEX_EXEC_SERVER_URL: 'none' },
      shell: false,
      windowsHide: true,
      stdio: 'pipe'
    }))
    proc.stderr.resume()
    proc.stdin.on('error', () => this.fatal('中心端 Codex 输入通道关闭。'))
    proc.stdout.on('error', () => this.fatal('中心端 Codex 输出通道关闭。'))
    proc.stderr.on('error', () => this.fatal('中心端 Codex 日志通道关闭。'))
    proc.on('error', () => this.fatal('无法启动中心端 Codex，请检查命令路径。'))
    proc.once('exit', () => this.fatal('中心端 Codex 进程已退出。'))
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => this.read(chunk))
    proc.stdout.once('end', () => this.fatal('中心端 Codex 已断开。'))

    await this.rpc('initialize', {
      clientInfo: { name: 'orca_device_bridge', title: '个人设备桥', version: pluginVersion },
      capabilities: { experimentalApi: true }
    })
    this.write({ method: 'initialized', params: {} })
    return this.sessionPolicy()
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
        if (!Array.isArray(page.data)) throw Error('中心模型列表不可用。')
        rows.push(...page.data.slice(0, 100))
        const next = text(page.nextCursor)
        if (!next) break
        if (cursors.has(next) || i === 19) throw Error('中心模型目录分页异常。')
        cursors.add(next)
        cursor = next
      }
      return cleanCatalog({ data: rows, model: config.model, effort: config.model_reasoning_effort })
    } finally {
      this.close()
    }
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
      const reply = await this.rpc('thread/start', {
        cwd: opts.cwd,
        ephemeral: true,
        ...(full
          ? { sandbox: 'danger-full-access', approvalPolicy: 'never' }
          : { sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' }),
        modelProvider: provider,
        ...(opts.model ? { model: opts.model } : {}),
        dynamicTools: full ? [] : [EDIT_TOOL],
        developerInstructions: full
          ? '本次会话已在工作机获授权。仅在所选工作机环境执行任务，可用项目命令、apply_patch 和联网查询。仅处理用户请求的内容，避免无关改动。不得读取登录令牌或私钥。'
          : '只在已选工作机目录操作。编辑或新建文本只能调用 propose_file_edit，等待工作机确认结果。禁止通过命令、apply_patch 或其他手段写入。请求被拒绝后不换其他途径重试。不要读取密钥、令牌或登录配置。',
        environments: [
          {
            environmentId: opts.environmentId,
            cwd: opts.workspace,
            runtimeWorkspaceRoots: [opts.workspace]
          }
        ],
        config: { mcp_servers: mcpServers, web_search: full ? 'live' : 'disabled' }
      })
      const roots = reply.runtimeWorkspaceRoots
      if (
        !object(reply.thread) ||
        !text(reply.thread.id) ||
        reply.modelProvider !== provider ||
        !Array.isArray(roots) ||
        roots.length !== 1 ||
        !inRoot(opts.workspace, text(roots[0]), true) ||
        !object(reply.sandbox) ||
        (full
          ? reply.sandbox.type !== 'dangerFullAccess' || reply.approvalPolicy !== 'never'
          : reply.sandbox.type !== 'readOnly' ||
            reply.sandbox.networkAccess !== false ||
            reply.approvalsReviewer !== 'user' ||
            reply.approvalPolicy !== 'on-request')
      ) {
        throw new Error('Codex 未确认目标工作区、模型来源或所选权限，已停止会话。')
      }
      this.threadId = text(reply.thread.id)
      this.emit({
        type: 'ready',
        model: text(reply.model) || opts.model,
        ...(opts.nativeControls && safeEffort(reply.reasoningEffort)
          ? { effort: reply.reasoningEffort }
          : {}),
        ...(full ? { fullAccess: true } : {})
      })
    } catch (error) {
      this.close()
      if (error instanceof Error && !('code' in error)) throw error
      throw new Error('无法启动中心的 Codex，请检查版本和执行权限。')
    }
  }

  private async sessionPolicy() {
    const { testEndpoint, expectedEmail } = this.opts
    if (!testEndpoint || expectedEmail !== undefined) {
      const current = await this.rpc('account/read', { refreshToken: false })
      if (!object(current.account) || current.account.type !== 'chatgpt') {
        throw new Error('请先在中心端用 ChatGPT 登录 Codex。本插件不使用 API Key。')
      }
      if (expectedEmail !== undefined) {
        const expected = text(expectedEmail).toLowerCase()
        if (
          !/^[^\s@]+@[^\s@]+$/.test(expected) ||
          text(current.account.email).toLowerCase() !== expected
        )
          throw new Error('无法确认中心选定的 Codex 账号，请在中心检查登录。')
      }
      this.identityValid = this.quota.verify(current)
    }
    // 配置表只在中心进程内取名，禁用逐项合并的 MCP。仅显式隔离测试才校验模拟地址。
    const { config } = await this.rpc('config/read', { includeLayers: false })
    if (!object(config)) throw new Error('无法核对 Codex 配置。')
    const provider = text(config.model_provider) || 'openai'
    if (testEndpoint) {
      const p = object(config.model_providers) && config.model_providers[provider]
      if (provider === 'openai' || !object(p) || p.base_url !== testEndpoint) {
        throw new Error('模拟服务未绑定到预期的本地地址。')
      }
    } else if (provider !== 'openai') {
      throw new Error('中心当前配置了其他模型服务，请使用标准的 ChatGPT 登录环境。')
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
    if (this.closed || !this.child?.stdin.writable) throw new Error('Codex 会话已关闭。')
    this.child.stdin.write(JSON.stringify(value) + '\n')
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
      const timer = setTimeout(() => {
        if (!softTimeout) return this.fatal('Codex 等待超时（' + method + '），请重新建立会话。')
        if (this.pending.delete(id)) reject(new Error('中心额度读取超时。'))
      }, softTimeout ?? RPC_TIMEOUT_MS)
      this.pending.set(id, { method, resolve, reject, timer })
      try {
        this.write({ id, method, params })
      } catch {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new Error('无法向 Codex 发送请求。'))
      }
    })
  }

  private read(chunk: string): void {
    if (this.closed) return
    this.buffer += chunk
    try {
      let end: number
      while (!this.closed && (end = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, end)
        this.buffer = this.buffer.slice(end + 1)
        if (!line.trim()) continue
        if (Buffer.byteLength(line) > MAX_FRAME_BYTES) throw new Error()
        const msg: unknown = JSON.parse(line)
        if (!object(msg)) throw new Error()
        if (typeof msg.method === 'string') {
          const params = object(msg.params) ? msg.params : {}
          if (typeof msg.id === 'string' || typeof msg.id === 'number')
            this.serverRequest(msg.id, msg.method, params)
          else this.notify(msg.method, params)
        } else if (typeof msg.id === 'number') {
          const req = this.pending.get(msg.id)
          if (!req) continue
          clearTimeout(req.timer)
          this.pending.delete(msg.id)
          if (msg.error || !object(msg.result))
            req.reject(new Error(errorMessage(req.method, msg.error)))
          else {
            // 通知可能与应答同批到达，不能等到 await 恢复后才登记本轮。
            if (req.method === 'turn/start' && this.turn && !this.turn.id && object(msg.result.turn)) {
              this.bindTurn(this.turn, text(msg.result.turn.id))
            }
            req.resolve(msg.result)
          }
        }
      }
      if (Buffer.byteLength(this.buffer) > MAX_FRAME_BYTES) throw new Error()
    } catch {
      this.fatal('中心 Codex 返回了损坏或过大的消息。')
    }
  }

  private bindTurn(turn: Turn, id: string) {
    turn.id = id
    if (!('catalogOnly' in this.opts) && this.opts.meter) this.usage.bind(id, turn.report)
  }

  async send(prompt: string, effort?: string, model?: string): Promise<void> {
    if (model !== undefined && (!safeModel(model) || !model)) throw Error('模型名称无效。')
    if (effort !== undefined && !safeEffort(effort)) throw Error('无效的推理强度。')
    if (this.closed || !this.threadId) throw new Error('请先建立会话。')
    if (this.turn) throw new Error('本轮仍在进行。')
    if (!prompt.trim() || Buffer.byteLength(prompt) > 128 * 1024)
      throw new Error('消息为空或超过大小限制。')
    const current: Turn = {
      text: '',
      cancelling: false,
      report: 'catalogOnly' in this.opts ? undefined : this.opts.meter?.bindUsage?.()
    }
    this.turn = current
    this.watch()
    try {
      const result = await this.rpc('turn/start', {
        threadId: this.threadId,
        input: [{ type: 'text', text: prompt }],
        ...(effort ? { effort } : {}),
        ...(model ? { model } : {})
      })
      if (this.turn !== current) return
      const id = object(result.turn) ? text(result.turn.id) : ''
      if (!id || (current.id && current.id !== id)) {
        this.fatal('中心端回合标识不一致。')
        return
      }
      if (!current.id) this.bindTurn(current, id)
      if (current.cancelling) this.interrupt(current)
    } catch (error) {
      if (this.turn === current) this.finish()
      throw error
    }
  }

  private watch(): void {
    clearTimeout(this.idle)
    this.idle = setTimeout(() => this.fatal('会话长时间无响应，请重新连接。'), IDLE_TIMEOUT_MS)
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
    if (method === 'account/rateLimits/updated' && meter && this.identityValid) {
      const snapshot = this.quota.snapshot(p, true)
      if (snapshot) meter.quota(snapshot)
      return
    }
    if (method === 'environment/disconnected' && p.environmentId === this.opts.environmentId)
      return this.fatal('工作机已断开。')
    if (!this.threadId || p.threadId !== this.threadId) return
    if (method === 'thread/closed') return this.fatal('中心会话已断开。')
    const turn = this.turn
    if (method === 'thread/tokenUsage/updated' && meter) {
      const id = text(p.turnId)
      if (turn?.id && turn.id === id) this.watch()
      this.usage.update(id, p.tokenUsage, turn?.id === id ? meter.usage : undefined)
      return
    }
    if (!turn) return
    const incoming = object(p.turn) ? text(p.turn.id) : text(p.turnId)
    if (method === 'turn/started' && !turn.id) this.bindTurn(turn, incoming)
    if (!turn.id || turn.id !== incoming) return
    this.watch()
    if (method === 'error' && p.willRetry === false && p.turnId === turn.id)
      return this.recordLimit(turn, p.error)
    if (method === 'turn/completed' && object(p.turn)) {
      if (p.turn.status === 'failed') this.recordLimit(turn, p.turn.error)
      this.finish()
      if (turn.cancelling || p.turn.status === 'interrupted') {
        this.emit({ type: 'failure', text: '本轮已取消。' })
      } else if (p.turn.status === 'completed') {
        this.emit({ type: 'complete', text: turn.lastMessage || turn.text })
      } else {
        this.emit({
          type: 'failure',
          text: turn.usageLimited
            ? '中心当前账号的 Codex 用量已达上限。'
            : errorMessage('turn', p.turn.error)
        })
      }
      return
    }
    if (turn.cancelling) return
    if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      const item = text(p.itemId)
      if (turn.lastItem !== item) {
        turn.text = ''
        turn.lastMessage = undefined
        turn.lastItem = item
      }
      turn.text += p.delta
      if (turn.text.length > 512 * 1024) return this.fatal('消息过长，请缩小处理范围。')
      this.emit({ type: 'delta', text: p.delta })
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
      if (command) this.emit(command)
      return
    }
    if (method === 'item/completed' && object(p.item)) {
      const item = p.item
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        turn.lastMessage = item.text
      } else if (item.type === 'commandExecution') {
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
      const turn = this.turn
      if (
        !this.opts.fullAccess &&
        !this.approval &&
        turn?.id &&
        !turn.cancelling &&
        p.threadId === this.threadId &&
        p.turnId === turn.id &&
        (p.environmentId == null || p.environmentId === this.opts.environmentId) &&
        p.tool === EDIT_TOOL.name &&
        !p.namespace &&
        validEdit(args)
      ) {
        this.emit({
          type: 'edit',
          id: this.prompt(id, 'edit'),
          path: args.path,
          before: args.before,
          after: args.after
        })
      } else this.editResult(id, false)
      return
    }
    // 该版本的文件补丁审批缺少执行环境标识，无法证明落点，必须拒绝。
    if (method === 'item/fileChange/requestApproval') {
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
      turn?.id &&
      !turn.cancelling &&
      this.threadId === p.threadId &&
      p.turnId === turn.id &&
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
    if (!valid || this.approval) {
      this.write({ id, result: { decision: 'decline' } })
      if (turn)
        this.emit({
          type: 'tool',
          text: this.opts.fullAccess
            ? '本次操作要求额外权限，已按主机策略拒绝。'
            : this.approval
              ? '另有待审批的命令，已拒绝并行请求。'
              : p.networkApprovalContext || p.additionalPermissions
                ? '逐次审批模式限制联网及额外权限。若要使用 GitHub 等网络服务，可在新会话选择完全访问。'
                : NOT_ALLOWED
        })
      return
    }
    this.emit({
      type: 'approval',
      id: this.prompt(id, 'command'),
      command,
      cwd,
      reason: text(p.reason).slice(0, 512)
    })
  }

  private editResult(id: RpcId, success: boolean): void {
    const message = success
      ? '工作机已批准并完成本次文本写入。'
      : '工作机拒绝或无法完成此次编辑。不得改用命令写入。'
    this.write({ id, result: { success, contentItems: [{ type: 'inputText', text: message }] } })
  }

  private prompt(id: RpcId, kind: Approval['kind']): string {
    const promptId = randomUUID()
    const timer = setTimeout(() => {
      if (this.approval?.id === promptId) this.cancel()
    }, APPROVAL_TIMEOUT_MS)
    this.approval = { id: promptId, rpcId: id, timer, kind }
    return promptId
  }

  approve(id: string, accept: boolean): void {
    const approval = this.approval
    if (this.closed || !approval || !this.turn || approval.id !== id) throw new Error('审批已失效。')
    clearTimeout(approval.timer)
    this.approval = undefined
    if (approval.kind === 'edit') return this.editResult(approval.rpcId, accept === true)
    this.write({ id: approval.rpcId, result: { decision: accept === true ? 'accept' : 'decline' } })
  }

  cancel(): void {
    const turn = this.turn
    if (!turn || turn.cancelling || this.closed) return
    turn.cancelling = true
    if (this.approval) {
      const { timer, rpcId, kind } = this.approval
      clearTimeout(timer)
      this.approval = undefined
      if (kind === 'edit') this.editResult(rpcId, false)
      else this.write({ id: rpcId, result: { decision: 'cancel' } })
    }
    if (turn.id) this.interrupt(turn)
  }

  private interrupt(turn: Turn): void {
    if (turn.interruptSent) return
    turn.interruptSent = true
    void this.rpc('turn/interrupt', { threadId: this.threadId, turnId: turn.id }).catch(() => {
      if (this.turn === turn) this.fatal('中断请求失败，已关闭中心会话。')
    })
  }

  private finish(): void {
    clearTimeout(this.idle)
    clearTimeout(this.approval?.timer)
    this.approval = undefined
    this.turn = undefined
  }

  private fatal(reason: string): void {
    if (this.closed) return
    const started = !!this.threadId
    this.close(reason)
    if (started) {
      try {
        this.opts.emit?.({ type: 'closed', text: reason })
      } catch {
        /* 通道已关闭。 */
      }
    }
  }

  close(reason = '中心会话已关闭。'): void {
    if (this.closed) return
    this.closed = true
    this.finish()
    this.buffer = ''
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer)
      reject(new Error(reason))
    }
    this.pending.clear()
    const child = this.child
    if (child && child.exitCode === null && child.signalCode === null && child.pid) {
      child.stdin.end()
      const force = setTimeout(() => child.kill('SIGKILL'), 1_000)
      force.unref()
      child.once('exit', () => clearTimeout(force))
    }
  }
}
