import { createHash, randomBytes } from 'node:crypto'
import {
  agentNames,
  providerIds,
  type Diagnostic,
  type DiagnosticStep,
  type DiagnosticQuery,
  type DiagnosticPage,
  type Device
} from '../protocol.ts'
import { pluginVersion } from './version.ts'
import { safeUpdateDetails, updateMessage } from '../update/detail.ts'
import { runtimeDetails, runtimeMessage } from './runtime-diagnostic.ts'
import { systemCode } from './runtime-io.ts'
import type { DiagnosticStore } from './diagnostic-store.ts'
import { maxSteps, safeTool, toolFields } from './tool-diagnostic.ts'
import { reasonLabel } from '../diagnostic-reasons.ts'

// 不从异常文字合成摘要。代码和模板是面板、复制及两端协议共用的白名单。
export const messages = {
  CURSOR_TOOL_UNSUPPORTED: 'Cursor 请求了当前版本不支持的工具，已停止本轮。',
  CURSOR_INTERACTION_INVALID: 'Cursor 的交互请求或回执不匹配，已停止本轮。',
  CURSOR_RETRY_BLOCKED: 'Cursor 重试可能重复执行操作，已停止本轮。请先核对工作机上的结果。',
  CURSOR_REPLAY_IGNORED: 'Cursor 重连后重复上报了已核对的完成事件，已忽略重复通知。',
  MODEL_MISMATCH: '中心未确认所选模型或推理档位，请重新读取模型。',
  SESSION_MISMATCH: '智能体返回的会话与本次请求不符。',
  ECHO_MISMATCH: '智能体未确认本轮输入，已停止。',
  TOOL_SEQUENCE: '工具调用顺序或标识异常，已停止本轮。',
  TOOL_RECEIPT_MISSING: '未收到工作机执行确认，请先核对实际操作结果。',
  TOOL_DENIED: '工具操作已被拒绝。',
  WEB_DENIED: 'Cursor 已拒绝网页工具，模型可以继续回答。',
  TOOL_FAILED: '工作机工具未能完成操作。',
  WARNINGS_TRUNCATED: '本轮已记录 16 类警告，其余警告已省略，终止原因仍会记录。',
  APPROVAL_DENIED: '工作机用户拒绝了操作。',
  APPROVAL_TIMEOUT: '工作机审批超时，操作已拒绝。',
  STREAM_INVALID_EVENT: '智能体返回了无法识别的事件。',
  STREAM_INVALID_JSON: '智能体返回的事件不是有效的 JSON。',
  STREAM_TOO_LARGE: '智能体输出超过限制。',
  RESULT_MISSING: '智能体结束时没有完整结果，请核对已执行的步骤。',
  PROCESS_EXITED: '智能体进程意外退出，请查看退出码或终止信号。',
  PROCESS_START: '智能体进程未能启动，请核对安装与权限。',
  PROCESS_INPUT: '智能体输入通道已关闭。',
  PROCESS_OUTPUT: '智能体输出或日志通道异常。',
  HANDSHAKE_TIMEOUT: '智能体握手超时。',
  HOOK_UNAVAILABLE: '原生工具未能启用，已在交付前尝试文本通道。',
  HOOK_REJECTED: '工具通道校验失败，本轮已停止。',
  TIMEOUT: '操作超时，请检查连接和智能体状态。',
  CODEX_COMPACTION_TIMEOUT: 'Codex 压缩上下文超时。再次发送时会新建线程，使用本机保留的最近记录。',
  CENTER_UPDATING: '中心正准备升级，暂不接收新请求。请在升级完成后重新发送。',
  CANCELLED: '本轮已由用户取消。',
  AUTH_FAILED: '登录不可用，请在中心核对登录状态。',
  ACCOUNT_TIMEOUT: '中心读取 Orca 的 Codex 账号信息超时，请稍后重试。',
  ACCOUNT_READ_FAILED: '中心无法读取本机 Orca 的 Codex 账号信息，请检查 Orca 运行状态后重试。',
  ACCOUNT_INVALID: 'Orca 返回的 Codex 账号信息格式异常，请在中心重新读取。',
  PROFILE_READ_FAILED: '中心无法读取本机智能体配置，请检查配置后刷新。',
  CURSOR_COMMAND: '中心的 Cursor 命令不可用，请检查自建命令和 CLI 版本。',
  PROFILE_CHANGED: '中心选定的命令或配置已变化，请重新读取并确认。',
  API_NOT_CONFIGURED: '中心未配置该模型服务所需的 API 密钥。',
  POOL_CHANGED: '中心的分配设置已变化，请刷新模型后重试。',
  POOL_EMPTY: '中心没有可用的已选登录或配置，请检查分配设置。',
  QUOTA_UNKNOWN: '中心没有可用的最新额度信息，请刷新账号额度后重试。',
  POOL_EXHAUSTED: '中心选中的账号暂时没有可用额度，请核对额度和分配设置。',
  POOL_CATALOG_FAILED: '中心没有可用的模型目录，请检查所选登录或配置的模型列表。',
  CODEX_ACCOUNT_INVALID: '无法核对 Codex 返回的账号信息，请在中心重新读取。',
  CODEX_ACCOUNT_MISMATCH: '无法确认中心选定的 Codex 账号，请在中心检查登录。',
  CODEX_CONFIG_INVALID: '无法核对 Codex 配置，请检查中心的 Codex 设置。',
  CODEX_PROVIDER: '中心配置了其他模型服务，请在中心使用标准的 ChatGPT 登录环境。',
  CODEX_INITIALIZE: '中心与 Codex 初始化握手失败，请检查中心的 Codex 版本。',
  CODEX_ACCOUNT_FAILED: '中心向 Codex 查询当前登录失败，请稍后重试。',
  CODEX_CONFIG_FAILED: '中心向 Codex 读取配置失败，请检查中心的 Codex 设置。',
  CODEX_DIRECTORY: '中心无法创建 Codex 临时目录，请检查磁盘空间和写入权限。',
  SESSION_UNCONFIRMED: 'Codex 未确认目标工作区、模型来源或所选权限，已停止会话。',
  SESSION_CLOSED: '中心的 Codex 会话已关闭，请重新建立会话。',
  PROVIDER_DENIED: '模型服务拒绝了请求，请在中心核对服务权限。',
  ACCESS_DENIED: '当前设备或模型未获授权。',
  ACCESS_REVOKED: '设备授权已变更，会话已结束。',
  SESSION_LIMIT: '同时进行的会话数已达上限。',
  MODEL_UNAVAILABLE: '所选模型当前不可用，请在中心重新读取模型。',
  USAGE_LIMIT: '当前账号用量已达上限。',
  POLICY_LIMIT: '本轮受到设备用量策略限制。',
  RATE_LIMIT: '服务暂时限流，请稍后再试。',
  API_FAILED: '模型服务请求失败。',
  MCP_FAILED: '智能体工具服务连接失败。',
  AGENT_RPC_FAILED: '中心智能体未返回有效的会话接口响应。',
  REQUEST_FAILED: '中心模型请求失败。',
  SESSION_FAILED: '会话未能启动或继续。',
  CONNECTION_LOST: '与另一端的连接已断开。',
  CONNECT_FAILED: '未能连接中心，请核对配对和网络。',
  LISTEN_FAILED: '中心无法监听所选网卡，请检查本机私网地址及端口占用。',
  CATALOG_FAILED: '未能读取中心模型列表，请在中心重新读取该服务的模型。',
  CATALOG_BUSY: '中心正在读取模型，请等待当前请求完成后重试。',
  CATALOG_INVALID: '中心返回的模型目录无效，请核对服务和插件版本。',
  CATALOG_EMPTY: '中心的智能体返回了空模型列表，请检查该服务的可用模型。',
  CATALOG_TIMEOUT: '等待中心返回模型列表超时，请稍后重试。',
  CENTER_RUNTIME_FAILED: '中心的运行环境准备失败，请在中心查看该服务的运行环境。',
  EXECUTOR_FAILED: '工作机执行器或执行通道异常。',
  PROTOCOL_INVALID: '设备桥协议校验失败，已停止操作。',
  UPDATE_FAILED: '工作机报告更新失败，未提供可识别的阶段。',
  DEVICE_UPDATE_REQUEST_FAILED: '中心未能发起更新，请检查设备在线状态和更新条件。',
  UPDATE_DOWNLOAD: '更新包下载失败。',
  UPDATE_TIMEOUT: '更新请求或接收超时。',
  UPDATE_INVALID: '更新包内容、版本或签名校验失败，已保留原版本。',
  UPDATE_INSTALL:
    '插件安装失败。工作机未提供具体步骤。请在工作机用新版正式包的 check-update 检查安装来源，再核对文件占用和 Orca 权限。',
  UPDATE_ROLLBACK: '插件回滚未能完成，请检查安装目录中的原副本。',
  UPDATE_RECONNECT: '未确认更新后重连，请检查工作机版本。',
  RUNTIME_FAILED: '本机运行环境准备失败，请查看「运行环境」中的详情。',
  SETTINGS_FAILED: '设备桥操作或配置保存失败。',
  INTERRUPTED: '会话中断，无法确认最终结果。'
} as const
export type Code = keyof typeof messages
export function diagnosticMessage(row: Pick<Diagnostic, 'code'> & Partial<Diagnostic>) {
  const fallback = messages[row.code as Code]
  const detail = reasonLabel(row.toolReason)
  if (row.code === 'TOOL_SEQUENCE' && row.level === 'warning')
    return '检测到工具调用或回执异常。' + (detail ? '（' + detail + '）' : '')
  if (detail && (row.code.startsWith('TOOL_') || row.code === 'CURSOR_RETRY_BLOCKED'))
    return fallback + '（' + detail + '）'
  if (row.code === 'PROCESS_START' || row.code === 'CODEX_DIRECTORY') {
    const code = systemCode({ code: row.systemCode })
    return fallback + (code ? '（' + code + '）' : '')
  }
  if (row.code === 'CONNECT_FAILED' || row.code === 'LISTEN_FAILED') {
    const code = systemCode({ code: row.systemCode })
    const hint = networkHints.get(code)
    return (hint ?? fallback) + (code ? '（' + code + '）' : '')
  }
  if (
    row.code === 'RUNTIME_FAILED' &&
    (row.runtimeStep || row.systemCode || row.http || row.exit !== undefined || row.signal)
  )
    return runtimeMessage(
      row,
      row.agent === 'codex' ? 'Codex CLI' : row.agent ? agentNames[row.agent] : '本机运行环境'
    )
  return row.code.startsWith('UPDATE_') ? updateMessage(row.code, row, fallback) : fallback
}
const networkHints = new Map([
  ['ECONNREFUSED', '中心地址拒绝连接，请核对监听地址和端口。'],
  ['ECONNRESET', '与中心的连接被重置。'],
  ['ETIMEDOUT', '连接中心超时。'],
  ['ENETUNREACH', '当前网络无法到达中心。'],
  ['EHOSTUNREACH', '当前网络无法到达中心。'],
  ['EADDRINUSE', '中心端口占用，请更换端口。'],
  ['EADDRNOTAVAIL', '所选本机地址已不可用，请重新选择网卡。'],
  ['EACCES', '系统拒绝使用此地址或端口，请检查权限。'],
  ['EPERM', '系统拒绝使用此地址或端口，请检查权限。']
])
export type Details = Partial<
  Omit<Diagnostic, 'at' | 'ref' | 'code' | 'level' | 'version' | 'device' | 'side'>
>
export class Fault extends Error {
  readonly code: Code
  readonly details: Details
  constructor(code: Code, details: Details = {}) {
    super(diagnosticMessage({ ...details, code }))
    this.code = code
    this.details = details
  }
}
export const fault = (code: Code, details?: Details) => new Fault(code, details)
export const knownCode = (v: unknown): v is Code => typeof v === 'string' && Object.hasOwn(messages, v)
// 账号分配和 Codex 初始化都在创建会话和读取模型时执行。中转只转发固定提示。
export const preparationCodes: readonly Code[] = [
  'CURSOR_COMMAND',
  'PROFILE_CHANGED',
  'API_NOT_CONFIGURED',
  'ACCOUNT_TIMEOUT',
  'ACCOUNT_READ_FAILED',
  'ACCOUNT_INVALID',
  'PROFILE_READ_FAILED',
  'POOL_CHANGED',
  'POOL_EMPTY',
  'QUOTA_UNKNOWN',
  'POOL_EXHAUSTED',
  'POOL_CATALOG_FAILED',
  'CODEX_ACCOUNT_INVALID',
  'CODEX_ACCOUNT_MISMATCH',
  'CODEX_CONFIG_INVALID',
  'CODEX_PROVIDER',
  'CODEX_INITIALIZE',
  'CODEX_ACCOUNT_FAILED',
  'CODEX_CONFIG_FAILED',
  'CODEX_DIRECTORY'
]
// 目录请求只接受和本次请求相关的错误。不得把对端发来的任意文本或其它操作的码当成诊断。
const catalogCodes = new Set<Code>([
  ...preparationCodes,
  'CATALOG_FAILED',
  'CATALOG_BUSY',
  'CATALOG_INVALID',
  'CATALOG_EMPTY',
  'CATALOG_TIMEOUT',
  'CENTER_RUNTIME_FAILED',
  'ACCESS_DENIED',
  'ACCESS_REVOKED',
  'AUTH_FAILED',
  'MODEL_UNAVAILABLE',
  'USAGE_LIMIT',
  'RATE_LIMIT',
  'CONNECTION_LOST',
  'PROCESS_EXITED',
  'PROCESS_START',
  'PROCESS_INPUT',
  'PROCESS_OUTPUT',
  'STREAM_INVALID_JSON',
  'STREAM_TOO_LARGE',
  'STREAM_INVALID_EVENT',
  'PROTOCOL_INVALID',
  'TIMEOUT',
  'REQUEST_FAILED',
  'API_FAILED',
  'CANCELLED',
  'PROVIDER_DENIED'
])
export const catalogCode = (v: unknown): v is Code => knownCode(v) && catalogCodes.has(v)
export const validRef = (v: unknown): v is string =>
  typeof v === 'string' && /^ERR-[A-F0-9]{16}$/.test(v)
export function newRef() {
  return 'ERR-' + randomBytes(8).toString('hex').toUpperCase()
}
export function deviceKey(id: string) {
  return (
    'dev-' +
    createHash('sha256')
      .update('diagnostic-device:' + id)
      .digest('hex')
      .slice(0, 16)
  )
}
const enums = {
  stage:
    'start catalog connect auth handshake stream model tool approval exec transmit update download verify install rollback reconnect settings runtime close rpc',
  mode: 'native text mcp api codex',
  last: 'init user thinking assistant usage tool_call interaction_query connection retry result command ready handshake complete turn approval rpc delta error tool child other',
  stoppedBy: 'plugin user peer process provider policy timeout unknown',
  signal: 'SIGTERM SIGKILL SIGINT SIGABRT SIGSEGV SIGHUP SIGPIPE',
  effort: 'default none minimal low medium high xhigh max ultra persistent'
}
const isEnum = (k: keyof typeof enums, v: unknown) =>
  typeof v === 'string' && enums[k].split(' ').includes(v)
const version = (v: unknown) => typeof v === 'string' && /^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(v)
const models = new Set(
  'grok-4.7 gpt-6.3-astra gpt-6.2-sol gpt-5 gpt-5.1 gpt-5.2 gpt-5.3-codex gpt-5.4 gpt-5.5 gpt-6 composer-2.5 claude-opus-4-6 claude-sonnet-4-6 claude-haiku-4-5 glm-5.3-flash deepseek-v4.1-flash other'.split(
    ' '
  )
)
export function sanitize(raw: unknown): Diagnostic | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const r = raw as Diagnostic
  if (
    !knownCode(r.code) ||
    !validRef(r.ref) ||
    !Number.isSafeInteger(r.at) ||
    r.at <= 0 ||
    r.at > Date.now() + 60000 ||
    !version(r.version) ||
    !isEnum('stage', r.stage) ||
    !['center', 'work'].includes(r.side) ||
    !['error', 'warning'].includes(r.level)
  )
    return
  const out: Diagnostic = {
    at: r.at,
    ref: r.ref,
    version: r.version,
    stage: r.stage,
    level: r.level,
    side: r.side,
    code: r.code
  }
  if (typeof r.device === 'string' && /^dev-[a-f0-9]{16}$/.test(r.device)) out.device = r.device
  if (r.agent && providerIds.includes(r.agent)) out.agent = r.agent
  if (r.model) out.model = models.has(r.model) ? r.model : 'other'
  Object.assign(out, toolFields(r))
  if (r.last) out.last = 'other'
  for (const key of ['mode', 'last', 'effort', 'stoppedBy', 'signal'] as const)
    if (isEnum(key, r[key])) out[key] = r[key]
  if (version(r.target)) out.target = r.target
  if (r.code.startsWith('UPDATE_')) {
    if (version(r.installed)) out.installed = r.installed
    Object.assign(out, safeUpdateDetails(r.code, r))
  } else if (r.code === 'RUNTIME_FAILED') {
    Object.assign(out, runtimeDetails(r))
  } else if (r.code === 'CONNECT_FAILED' || r.code === 'LISTEN_FAILED') {
    const code = systemCode({ code: r.systemCode })
    if (code) out.systemCode = code
  } else {
    if (r.code === 'PROCESS_START' || r.code === 'CODEX_DIRECTORY') {
      const code = systemCode({ code: r.systemCode })
      if (code) out.systemCode = code
    }
    if (typeof r.exit === 'number' && Number.isInteger(r.exit) && Math.abs(r.exit) <= 4294967295)
      out.exit = r.exit
    if (typeof r.http === 'number' && Number.isInteger(r.http) && r.http >= 100 && r.http <= 599)
      out.http = r.http
  }
  if (version(r.cli) || r.cli === '2026.12.04-3564be9') out.cli = r.cli
  for (const key of ['delivered', 'confirmed', 'canContinue'] as const)
    if (typeof r[key] === 'boolean') out[key] = r[key]
  if (
    typeof r.elapsed === 'number' &&
    Number.isSafeInteger(r.elapsed) &&
    r.elapsed >= 0 &&
    r.elapsed <= 86400000
  )
    out.elapsed = r.elapsed
  return out
}
export class Diagnostics {
  private readonly installs = new Map<string, NodeJS.Timeout>()
  watchInstall(id: string, trace?: Trace, timeout = 90000) {
    clearTimeout(this.installs.get(id))
    this.installs.delete(id)
    if (!trace) return
    const timer = setTimeout(() => {
      this.installs.delete(id)
      trace.fail('UPDATE_RECONNECT', {
        stage: 'reconnect',
        updateStep: 'reconnect',
        stoppedBy: 'timeout'
      })
    }, timeout)
    timer.unref()
    this.installs.set(id, timer)
  }
  close() {
    for (const timer of this.installs.values()) clearTimeout(timer)
    this.installs.clear()
    return this.store.close()
  }
  readonly store: DiagnosticStore
  constructor(store: DiagnosticStore) {
    this.store = store
  }
  begin(side: Diagnostic['side'], stage: string, opts: Details = {}, device?: string, ref?: unknown) {
    return new Trace(this.store, side, { ...opts, stage }, device, ref)
  }
  async query(q: DiagnosticQuery, devices: Device[]): Promise<DiagnosticPage> {
    const rows = (await this.store.read()).map(sanitize).filter((d): d is Diagnostic => !!d)
    const ref = typeof q.ref === 'string' ? q.ref.trim().slice(0, 24).toUpperCase() : ''
    const key = q.device ? deviceKey(q.device) : undefined
    const filtered = rows.filter(
      (r) =>
        (!ref || r.ref.includes(ref)) &&
        (!q.device || r.device === q.device || r.device === key) &&
        (!q.agent || q.agent === r.agent) &&
        (!q.code || q.code === r.code) &&
        (!q.since || r.at >= q.since)
    )
    const offset = Number.isSafeInteger(q.offset) ? Math.max(0, q.offset!) : 0
    return {
      total: filtered.length,
      rows: filtered.slice(offset, offset + 20).map((r) => ({ ...r, message: diagnosticMessage(r) })),
      codes: [...new Set(rows.map((r) => r.code))].sort(),
      devices: devices.map((d) => ({ name: d.alias || d.name, id: deviceKey(d.id) })),
      volatile: this.store.volatile,
      dropped: this.store.dropped
    }
  }
}
export class Trace {
  readonly ref: string
  readonly data: Details
  private readonly store: DiagnosticStore
  private readonly side: Diagnostic['side']
  private readonly device?: string
  private readonly start = Date.now()
  private warned = new Set<string>()
  private sequence = 0
  private writtenAt = 0
  private first?: Code
  constructor(
    store: DiagnosticStore,
    side: Diagnostic['side'],
    data: Details,
    device?: string,
    ref?: unknown
  ) {
    this.store = store
    this.side = side
    this.data = data
    this.device = device ? deviceKey(device) : undefined
    this.ref = validRef(ref) ? ref : newRef()
  }
  note(fields: Details) {
    Object.assign(this.data, fields)
  }
  nextTool() {
    return ++this.sequence
  }
  step(phase: string, fields: Omit<DiagnosticStep, 'ms' | 'phase'> = {}) {
    if (this.first) return
    const steps = (this.data.steps ??= [])
    if (steps.length >= maxSteps) steps.shift()
    const { tool, seq, exit, reason } = fields
    steps.push({
      ms: Math.max(0, Date.now() - this.start),
      phase,
      tool: tool && safeTool(tool),
      seq,
      exit,
      reason
    })
  }
  private write(code: Code, level: Diagnostic['level'], details: Details) {
    try {
      // 复制索引由编号、时间、错误码组成。同毫秒内的不同工具也要可单独定位。
      const now = Date.now()
      const at = (this.writtenAt = Math.max(now, this.writtenAt + 1))
      const row = sanitize({
        ...this.data,
        ...(details.tool &&
          this.data.tool !== details.tool && {
            toolSeq: undefined,
            toolPhase: undefined,
            confirmed: undefined
          }),
        ...((code === 'ACCOUNT_TIMEOUT' || code === 'CATALOG_TIMEOUT' || code === 'TIMEOUT') && {
          stoppedBy: 'timeout'
        }),
        ...details,
        at,
        ref: this.ref,
        side: this.side,
        version: pluginVersion,
        elapsed: Math.max(0, now - this.start),
        device: this.device,
        code,
        level
      })
      if (row) this.store.record(row)
    } catch {
      /* 诊断不能改变任务结算。 */
    }
  }
  warn(code: Code, fields: Details = {}) {
    // 不同工具与原因不能相互吞掉，同轮重复失败合并，最终错误仍单独记录。
    const key = [code, fields.tool && safeTool(fields.tool), fields.toolReason, fields.toolExit].join(
      '/'
    )
    if (this.first || this.warned.has(key) || this.warned.size > 16) return
    this.warned.add(key)
    if (this.warned.size > 16) return this.write('WARNINGS_TRUNCATED', 'warning', {})
    this.write(code, 'warning', fields)
  }
  fail(code: Code, fields: Details = {}) {
    if (!this.first) {
      if (this.data.tool && (code === 'TIMEOUT' || code === 'CANCELLED' || code === 'CONNECTION_LOST')) {
        const toolPhase = code === 'TIMEOUT' ? 'timeout' : code === 'CANCELLED' ? 'cancelled' : 'missing'
        const toolReason =
          code === 'TIMEOUT' ? 'receipt_timeout' : code === 'CANCELLED' ? 'cancelled' : 'connection_lost'
        this.step(toolPhase, { tool: this.data.tool, seq: this.data.toolSeq, reason: toolReason })
        fields = { toolPhase, toolReason, ...fields }
      }
      this.first = code
      this.write(code, code === 'CANCELLED' || code === 'APPROVAL_DENIED' ? 'warning' : 'error', fields)
    }
    return { ref: this.ref, code: this.first }
  }
}
