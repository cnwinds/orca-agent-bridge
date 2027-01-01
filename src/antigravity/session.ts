import { pluginVersion } from '../core/version.ts'
import { Fault, fault, messages } from '../core/diagnostics.ts'
import { systemCode } from '../core/runtime-io.ts'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentSession, CodexEvent } from '../core/api.ts'
import { withContext, type Extra } from '../core/input.ts'
import { lineReader } from '../core/lines.ts'
import { idleMessage, toolTimeoutMessage, TurnWatch } from '../core/turn-watch.ts'
import type { ModelCatalog } from '../core/models.ts'
import {
  agyBinary,
  privateEnv,
  verifiedAgy,
  modelCatalog,
  chooseModel,
  scratch,
  removeScratch
} from './catalog.ts'
import { WorkMcp, isWorkTool, workPrompt } from './mcp.ts'
import { beginTool, toolOutcome, safeTool } from '../core/tool-diagnostic.ts'

type Obj = Record<string, unknown>
const obj = (o: unknown): o is Obj => !!o && typeof o === 'object' && !Array.isArray(o)
type Options = {
  trace?: () => import('../core/diagnostics.ts').Trace | undefined
  model: string
  fullAccess: boolean
  windows: boolean
  emit: (e: CodexEvent) => void
  fatal: (message: string) => void
  tool: (data: Obj) => void
}
export function permission(p: unknown, session: string) {
  if (!obj(p) || p.sessionId !== session || !obj(p.toolCall) || !Array.isArray(p.options)) return
  const call = p.toolCall
  const input = call.rawInput
  const yes =
    call.name === 'call_mcp_tool' &&
    obj(input) &&
    input.ServerName === 'bridge' &&
    isWorkTool(input.ToolName)
  const item = p.options.find((v) => obj(v) && v.kind === (yes ? 'allow_once' : 'reject_once'))
  if (obj(item) && typeof item.optionId === 'string') return item.optionId
}
export class AntigravitySession implements AgentSession {
  private opts: Options
  private dir = ''
  private proc?: ChildProcessWithoutNullStreams
  private session = ''
  private closed = false
  private turn = ''
  private watch?: TurnWatch
  private cancelled = false
  private n = 0
  private rpcs = new Map<number, { finish: (v?: unknown) => void }>()
  private call?: { id: string; finish: (v?: string, error?: boolean, detail?: unknown) => void }
  private serial = Promise.resolve()
  private pending = 0
  private catalog?: ModelCatalog
  private selected = ''
  private text = ''
  private server = new WorkMcp(
    (tool, args) => this.invoke(tool, args),
    () => this.opts.trace?.()
  )
  constructor(opts: Options) {
    this.opts = opts
  }
  private fatal(
    code: import('../core/diagnostics.ts').Code = 'EXECUTOR_FAILED',
    details: import('../core/diagnostics.ts').Details = {}
  ) {
    if (!this.closed) this.opts.trace?.()?.fail(code, { mode: 'mcp', canContinue: false, ...details })
    if (!this.closed)
      this.opts.fatal(
        code === 'TIMEOUT'
          ? details.stage === 'rpc'
            ? 'Antigravity 会话接口响应超时，请核对中心进程。'
            : details.stage === 'tool'
              ? toolTimeoutMessage
              : idleMessage
          : 'Antigravity 已断开。' + messages[code]
      )
    this.close()
  }
  private write(data: Obj) {
    const p = this.proc
    if (!p || this.closed || !p.stdin.writable || p.stdin.writableLength > 32 * 1024 * 1024)
      throw Error()
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
  }
  private rpc(method: string, params: Obj, timeout = 16000) {
    return new Promise<Obj>((resolve, reject) => {
      const id = ++this.n
      // session/prompt 覆盖整个回合，由 TurnWatch 跟踪模型和工作机的进展。
      const timer =
        method === 'session/prompt'
          ? undefined
          : setTimeout(() => {
              finish()
              this.fatal('TIMEOUT', { stage: 'rpc', stoppedBy: 'timeout' })
            }, timeout)
      const finish = (value?: unknown) => {
        clearTimeout(timer)
        this.rpcs.delete(id)
        if (obj(value)) resolve(value)
        else reject(fault('AGENT_RPC_FAILED', { stage: 'rpc', mode: 'mcp' }))
      }
      this.rpcs.set(id, { finish })
      try {
        this.write({ id, method, params })
      } catch {
        this.opts.trace?.()?.fail('PROCESS_INPUT', { stage: 'rpc', mode: 'mcp' })
        finish()
      }
    })
  }
  private packet(frame: unknown) {
    if (!obj(frame) || this.closed) return
    const { id, method, params } = frame
    if (!method && typeof id === 'number') return this.rpcs.get(id)?.finish(frame.result)
    if (typeof id === 'number' || typeof id === 'string') {
      if (method === 'session/request_permission') {
        const optionId = this.turn && !this.cancelled ? permission(params, this.session) : undefined
        if (
          this.turn &&
          !this.cancelled &&
          (!optionId ||
            !obj(params) ||
            !Array.isArray(params.options) ||
            !params.options.some((o) => obj(o) && o.kind === 'allow_once' && o.optionId === optionId))
        )
          this.opts.trace?.()?.warn('TOOL_DENIED', {
            stage: 'approval',
            tool: 'mcp',
            toolPhase: 'denied',
            toolReason: 'invalid_approval',
            stoppedBy: 'policy',
            confirmed: false
          })
        this.write({
          id,
          result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } }
        })
      } else this.write({ id, error: { code: -32601, message: 'Unsupported request' } })
      return
    }
    if (
      method !== 'session/update' ||
      !obj(params) ||
      params.sessionId !== this.session ||
      !obj(params.update) ||
      !this.turn ||
      this.cancelled
    )
      return
    const u = params.update
    if (
      (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') &&
      obj(u.content) &&
      u.content.type === 'text' &&
      typeof u.content.text === 'string'
    ) {
      if (u.content.text.trim()) this.watch?.progress()
      if (u.sessionUpdate === 'agent_thought_chunk') return
      if (this.text.length + u.content.text.length > 512000) throw Error()
      this.text += u.content.text
      this.opts.emit({ type: 'delta', text: u.content.text })
    } else if (
      u.sessionUpdate === 'tool_call' &&
      u.name !== undefined &&
      !['call_mcp_tool', 'manage_task', 'list_resources', 'read_resource'].includes(String(u.name))
    ) {
      throw Error()
    }
  }
  async start() {
    const binary = agyBinary()
    this.dir = scratch()
    const home = join(this.dir, 'user'),
      cwd = join(this.dir, 'workspace')
    const folder = join(cwd, '.agents', 'agents')
    mkdirSync(home, { mode: 0o700 })
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const tag = 'bridge-' + randomUUID().slice(0, 12)
    const profile = [
      '---',
      'name: ' + tag,
      'description: Remote workstation coding assistant',
      'mainAgent: true',
      'subagent: false',
      'excludeDefaultComponents: true',
      'commandExecutionPolicy: off',
      'tools: []',
      '---',
      workPrompt,
      'Shell: ' +
        (this.opts.windows ? 'Windows PowerShell' : '/bin/sh') +
        '. Use the language of the user. For read/write/command requests always call the tool; do not invent results.'
    ].join('\n')
    writeFileSync(join(folder, tag + '.md'), profile, { mode: 0o600, flag: 'wx' })
    const url = await this.server.listen()
    if (this.closed) return
    const p = (this.proc = spawn(
      binary,
      [
        'acp',
        '--disable-telemetry',
        '--agent',
        tag,
        '--sandbox',
        '--gemini-dir',
        '.gemini',
        '--app-data-dir',
        'antigravity-cli'
      ],
      { cwd, env: privateEnv(home), stdio: 'pipe', windowsHide: true }
    ))
    p.stderr.resume()
    p.on('error', (e) => this.fatal('PROCESS_START', { stage: 'start', systemCode: systemCode(e) }))
    p.stdin.on('error', () => this.fatal('PROCESS_INPUT', { stage: 'rpc' }))
    for (const part of [p.stdout, p.stderr])
      part.on('error', () => this.fatal('PROCESS_OUTPUT', { stage: 'rpc' }))
    p.once('close', (exit, signal) => {
      this.fatal('PROCESS_EXITED', {
        exit: exit ?? undefined,
        signal: signal ?? undefined,
        stoppedBy: 'process'
      })
      void removeScratch(this.dir)
    })
    // 发出的图片可能在历史消息里原样回传。
    const read = lineReader(32 * 1024 * 1024, (line) => {
      if (line.trim()) this.packet(JSON.parse(line))
    })
    p.stdout.setEncoding('utf8')
    p.stdout.on('data', (chunk: string) => {
      if (this.closed) return
      try {
        read(chunk)
      } catch (e) {
        this.fatal(e instanceof SyntaxError ? 'STREAM_INVALID_JSON' : 'STREAM_INVALID_EVENT', {
          stoppedBy: 'plugin'
        })
      }
    })
    const init = await this.rpc('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'orca-device-bridge', version: pluginVersion },
      clientCapabilities: {}
    })
    if (
      init.protocolVersion !== 1 ||
      !obj(init.agentInfo) ||
      init.agentInfo.name !== 'Antigravity ACP Server' ||
      init.agentInfo.version !== verifiedAgy ||
      !obj(init.agentCapabilities) ||
      !obj(init.agentCapabilities.mcpCapabilities) ||
      init.agentCapabilities.mcpCapabilities.http !== true
    )
      throw Error('中心 Antigravity CLI 不兼容。')
    const s = await this.rpc(
      'session/new',
      { cwd, mcpServers: [{ name: 'bridge', type: 'http', url, headers: [] }] },
      24000
    )
    if (
      typeof s.sessionId !== 'string' ||
      !s.sessionId ||
      !obj(s.models) ||
      !Array.isArray(s.models.availableModels)
    )
      throw Error('Antigravity 无法建立会话。')
    this.session = s.sessionId
    this.catalog = modelCatalog(s.models.availableModels, String(s.models.currentModelId))
    this.selected = String(s.models.currentModelId)
    const chosen = chooseModel(this.catalog, this.opts.model)
    if (chosen.id !== this.selected) await this.select(chosen.id)
    this.opts.emit({
      type: 'ready',
      model: chosen.model,
      fullAccess: this.opts.fullAccess,
      effort: chosen.effort
    })
  }
  private async select(id: string) {
    await this.rpc('session/set_model', { sessionId: this.session, modelId: id })
    this.selected = id
  }
  private invoke(tool: string, args: Obj): Promise<string> {
    const turn = this.turn
    if (!turn || this.closed || this.cancelled || this.pending >= 8 || !isWorkTool(tool)) {
      if (turn && !this.closed && !this.cancelled)
        this.opts.trace?.()?.warn('TOOL_DENIED', {
          stage: 'tool',
          tool: safeTool(tool),
          toolPhase: 'denied',
          toolReason: this.pending >= 8 ? 'limit_exceeded' : 'unknown_tool',
          confirmed: false
        })
      return Promise.reject(Error('本轮工具请求无效。'))
    }
    this.pending++
    const run = this.serial.then(
      () =>
        new Promise<string>((resolve, reject) => {
          if (this.closed || this.turn !== turn || this.cancelled)
            return reject(Error('工具授权已结束。'))
          const id = randomUUID()
          const end = beginTool(this.opts.trace?.(), tool, 'sent')
          const finish = (v?: string, error?: boolean, detail?: unknown) => {
            if (this.call?.id !== id) return
            this.watch?.result()
            this.call = undefined
            if (typeof v === 'string') end?.(toolOutcome(tool, v, !!error, detail))
            else if (!this.cancelled && !this.closed) end?.({ reason: 'connection_lost' }, false)
            if (typeof v === 'string' && !error) resolve(v)
            else reject(Error(v || '工作机未完成请求。'))
          }
          this.watch?.tool(tool)
          this.call = { id, finish }
          try {
            this.opts.tool({ id, turn, tool, args })
          } catch {
            finish()
          }
        })
    )
    this.serial = run
      .then(
        () => {},
        () => {}
      )
      .finally(() => {
        this.pending--
      })
    return run
  }
  result(data: Obj) {
    if (!this.call || this.cancelled || this.closed) return
    if (data.turn !== this.turn || data.id !== this.call.id) {
      this.opts.trace?.()?.warn('TOOL_SEQUENCE', {
        stage: 'tool',
        toolPhase: 'invalid',
        toolReason: data.turn !== this.turn ? 'turn_mismatch' : 'id_mismatch',
        confirmed: false
      })
      return
    }
    if (
      typeof data.output !== 'string' ||
      data.output.length >= 2000000 ||
      (data.error !== undefined && typeof data.error !== 'boolean')
    ) {
      const oversized = typeof data.output === 'string' && data.output.length >= 2000000
      this.fatal(oversized ? 'STREAM_TOO_LARGE' : 'PROTOCOL_INVALID', {
        stage: 'tool',
        toolPhase: 'invalid',
        toolReason: oversized ? 'limit_exceeded' : 'invalid_response',
        confirmed: false,
        stoppedBy: 'plugin'
      })
      return
    }
    this.call.finish(data.output, data.error === true, data.toolReason)
  }
  async send(
    text: string,
    effort?: string,
    model?: string,
    { images = [], context, responseWait }: Extra = {},
    turn?: string
  ) {
    if (!this.catalog || !turn || this.turn || this.closed) throw Error()
    const prev = chooseModel(this.catalog, model || this.opts.model, effort)
    this.cancelled = false
    this.text = ''
    this.turn = turn
    this.watch = new TurnWatch(
      (stage) => this.fatal('TIMEOUT', { stage, stoppedBy: 'timeout' }),
      responseWait ? this.opts.emit : undefined
    )
    try {
      if ((model || effort) && this.selected !== prev.id) await this.select(prev.id)
      if (!this.cancelled) {
        // 保持为普通用户文本，禁止从工作机调用中心斜杠命令。
        const content = withContext(/^\s*\//.test(text) ? 'User message:\n' + text : text, context)
        this.opts.trace?.()?.note({ mode: 'mcp', stage: 'rpc', delivered: true })
        const r = await this.rpc('session/prompt', {
          sessionId: this.session,
          prompt: [
            { type: 'text', text: content },
            ...images.map(({ mimeType, data }) => ({ type: 'image', mimeType, data }))
          ]
        })
        if (!this.cancelled && !['end_turn', 'cancelled', 'max_tokens'].includes(String(r.stopReason)))
          throw fault('STREAM_INVALID_EVENT', { stage: 'rpc', last: 'result' })
      }
      this.watch.close()
      if (!this.closed) this.opts.emit({ type: 'complete', text: this.text })
    } catch (e) {
      this.watch.close()
      if (!this.closed) {
        if (this.cancelled) this.opts.emit({ type: 'complete', text: this.text })
        else {
          if (e instanceof Fault) this.opts.trace?.()?.fail(e.code, { ...e.details, canContinue: true })
          else this.opts.trace?.()?.fail('REQUEST_FAILED', { stage: 'rpc', canContinue: true })
          this.opts.emit({
            type: 'failure',
            text:
              e instanceof Fault ? e.message : 'Antigravity 请求失败，请检查中心登录、模型配额或网络。'
          })
        }
      }
    } finally {
      this.watch?.close()
      this.watch = undefined
      this.turn = ''
      this.call?.finish()
    }
  }
  approve() {
    throw Error('仅允许工作机处理审批。')
  }
  cancel() {
    if (!this.turn || this.closed) return
    this.cancelled = true
    this.watch?.close()
    this.call?.finish()
    try {
      this.write({ method: 'session/cancel', params: { sessionId: this.session } })
    } catch {
      this.fatal('PROCESS_INPUT', { stage: 'rpc' })
    }
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.watch?.close()
    this.turn = ''
    this.call?.finish()
    this.server.close()
    for (const item of this.rpcs.values()) item.finish()
    const p = this.proc
    if (!p) {
      if (this.dir) void removeScratch(this.dir)
      return
    }
    p.stdin.end()
    const timer = setTimeout(() => {
      if (p.exitCode === null) p.kill()
    }, 1800)
    timer.unref()
    p.once('close', () => clearTimeout(timer))
  }
}
