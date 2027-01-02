import type { Code } from '../core/diagnostics.ts'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativePrompt, WorkMcp, workTools } from '../antigravity/mcp.ts'
import { lineReader } from '../core/lines.ts'
import { mcpToolTimeoutMs } from '../core/turn-watch.ts'
import { safeModel } from '../core/models.ts'
import { cleanEnv } from '../core/platform.ts'
import { noteActivity, record, type Host, type Input, type Packet } from './process-chat.ts'
import { AgentError, type WorkChat } from './types.ts'

export type KiroSpawn = (
  binary: string,
  args: readonly string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    windowsHide: boolean
    shell: boolean
    stdio: 'pipe'
  }
) => ChildProcessWithoutNullStreams

export type KiroChatOptions = {
  binary: string
  spawn?: KiroSpawn
  environment?: NodeJS.ProcessEnv
}

export const kiroModel = (id: unknown): id is string =>
  safeModel(id) && !!id && !/^(auto|default|router|bridge-default)$/i.test(id)

const failed = '中心 Kiro 未完成本次请求，请检查登录及模型可用性。'
const cancelled = 'Kiro 请求已取消。'
const mismatch = '中心 Kiro 的模型或请求方式与所选值不一致，已停止请求。'
const toolBlocked = '中心 Kiro 返回了不允许的工具调用，已停止请求。'
const mcpFailed = '中心 Kiro 无法启动工作机工具，请检查连接。'
const invalid = 'Kiro 模型或强度无效。'
const maxOutput = 32 * 1024 * 1024
const maxLine = 32 * 1024 * 1024
const maxText = 1024 * 1024
const sessionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const workNames = new Set(workTools.map((tool) => tool.name))
const spawnProcess: KiroSpawn = (binary, args, options) => spawn(binary, [...args], options)

const lower = (value: unknown) => (typeof value === 'string' ? value.toLowerCase() : '')
const normalize = (value: unknown) =>
  typeof value === 'string' ? value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase() : ''

function textBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  const blocks = Array.isArray(content) ? content : content ? [content] : []
  return blocks.flatMap((block) =>
    record(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []
  )
}

function modelValues(source: Packet): string[] {
  const values: string[] = []
  const add = (value: unknown, depth = 0) => {
    if (typeof value === 'string') {
      if (value.trim()) values.push(value.trim())
      return
    }
    if (depth > 1 || !record(value)) return
    for (const key of ['id', 'modelId', 'model_id', 'model']) add(value[key], depth + 1)
  }
  for (const key of ['model', 'modelId', 'model_id']) add(source[key])
  const meta = record(source._meta) ? source._meta : undefined
  if (meta) {
    for (const key of ['model', 'modelId', 'model_id']) add(meta[key])
    if (record(meta.kiro)) for (const key of ['model', 'modelId', 'model_id']) add(meta.kiro[key])
  }
  return values
}

function sessionValue(source: Packet): string {
  const candidates: unknown[] = [source.sessionId, source.session_id]
  if (record(source.params)) candidates.push(source.params.sessionId, source.params.session_id)
  if (record(source.update)) candidates.push(source.update.sessionId, source.update.session_id)
  const meta = record(source._meta) ? source._meta : undefined
  if (meta && record(meta.kiro)) candidates.push(meta.kiro.sessionId, meta.kiro.session_id)
  for (const value of candidates) if (typeof value === 'string' && value) return value
  return ''
}

function toolName(update: Packet, title: boolean): string {
  // V3 先加载工具定义。通用调用的标题没有工具名称，目标在 rawInput 中。
  if (update.title === 'Tool Load' || update.title === 'Tool Call') {
    const raw = record(update.rawInput) ? update.rawInput : {}
    const id = update.title === 'Tool Load' ? raw.id : raw.tool_id
    if (typeof id === 'string' && id.startsWith('tool::bridge::')) {
      const name = id.slice('tool::bridge::'.length)
      if (workNames.has(name)) return name
    }
    return 'invalid'
  }
  for (const key of ['name', 'toolName', 'tool_name']) {
    const value = update[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  const meta = record(update._meta) ? update._meta : undefined
  if (meta) {
    for (const key of ['name', 'toolName', 'tool_name']) {
      const value = meta[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    if (record(meta.kiro)) {
      for (const key of ['name', 'toolName', 'tool_name']) {
        const value = meta.kiro[key]
        if (typeof value === 'string' && value.trim()) return value.trim()
      }
    }
  }
  return title && typeof update.title === 'string' ? update.title.trim() : ''
}

function allowedTool(name: string): boolean {
  if (workNames.has(name)) return true
  const match = /^(?:@?bridge[/_.:-]+|mcp__bridge__|mcp_bridge_)(.+)$/i.exec(name)
  return !!match && workNames.has(match[1])
}

class KiroChat implements WorkChat {
  private readonly host: Host
  private readonly options: KiroChatOptions
  private readonly server: WorkMcp
  private root = ''
  private cwd = ''
  private home = ''
  private name = ''
  private profile = ''
  private env: NodeJS.ProcessEnv = {}
  private sessionId = ''
  private hasContext = false
  private closed = false
  private child?: ChildProcessWithoutNullStreams
  private stopActive?: () => void
  private settled: Promise<unknown> = Promise.resolve()

  constructor(host: Host, options: KiroChatOptions) {
    this.host = host
    this.options = options
    this.server = new WorkMcp(host.tool, host.trace, host.activity)
  }

  async start() {
    if (!kiroModel(this.host.model) || this.host.effort) throw new AgentError(invalid)
    this.root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-kiro-chat-')))
    this.cwd = join(this.root, 'work')
    this.home = join(this.root, 'home')
    mkdirSync(this.cwd, { mode: 0o700 })
    mkdirSync(join(this.home, 'agents'), { recursive: true, mode: 0o700 })
    const source = this.options.environment ?? process.env
    const env = cleanEnv(source)
    if (source.KIRO_API_KEY) env.KIRO_API_KEY = source.KIRO_API_KEY
    env.KIRO_HOME = this.home
    env.NO_COLOR = '1'
    env.DO_NOT_TRACK = '1'
    this.env = env
    const url = await this.server.listen()
    if (this.closed) throw new AgentError(cancelled)
    this.name = 'bridge-' + randomUUID()
    this.profile = JSON.stringify({
      name: this.name,
      description: 'Workstation bridge',
      prompt:
        nativePrompt(this.host.windows) +
        ' Before calling an MCP tool, use load_resource on its tool::bridge:: ID to load the schema. Wait for the result before calling tool_call.',
      tools: ['@bridge'],
      excludedTools: [],
      resources: [],
      mcpServers: {
        bridge: {
          type: 'http',
          url,
          requestTimeout: mcpToolTimeoutMs
        }
      },
      hooks: {},
      includeMcpJson: false,
      includePowers: false
    })
    writeFileSync(join(this.home, 'agents', this.name + '.json'), this.profile, {
      flag: 'wx',
      mode: 0o600
    })
  }

  // Kiro 3.13.0 在 untrusted 模式下也会禁用会话档案指定的 MCP。
  // 只允许启动时新建的空目录，续聊前拒绝新增配置、目录替换及档案变更。
  private checkWorkspace() {
    try {
      const profile = join(this.home, 'agents', this.name + '.json')
      if (
        realpathSync.native(this.cwd) === this.cwd &&
        realpathSync.native(profile) === profile &&
        readdirSync(this.cwd).length === 0 &&
        readdirSync(this.root).every((entry) => entry === 'work' || entry === 'home') &&
        readFileSync(profile, 'utf8') === this.profile
      )
        return
    } catch {}
    throw new AgentError(mismatch)
  }

  async send(input: Input) {
    await this.settled
    if (input.signal.aborted) throw new AgentError(cancelled)
    if (this.closed || !this.name) throw new AgentError(failed)
    if (!kiroModel(input.model) || input.effort) throw new AgentError(invalid)
    if (!input.text.trim()) throw new AgentError(failed)
    this.checkWorkspace()
    const done = this.turn(input)
    this.settled = done.catch(() => {})
    await done
  }

  private turn(input: Input): Promise<void> {
    return new Promise((resolve, reject) => {
      const args = [
        'chat',
        '--v3',
        '--no-interactive',
        '--workspace-trust',
        'trusted',
        '--trust-tools=@bridge',
        '--require-mcp-startup',
        '--agent',
        this.name,
        '--model',
        input.model,
        '--output-format',
        'stream-json'
      ]
      if (this.sessionId) args.push('--resume-id', this.sessionId)
      else if (this.hasContext) args.push('--resume')
      let child: ChildProcessWithoutNullStreams
      try {
        child = (this.options.spawn ?? spawnProcess)(this.options.binary, args, {
          cwd: this.cwd,
          env: this.env,
          windowsHide: true,
          shell: false,
          stdio: 'pipe'
        })
      } catch {
        reject(new AgentError(failed))
        return
      }
      this.child = child
      const trace = this.host.trace?.()
      trace?.note({ stage: 'stream', mode: 'mcp' })
      let cause: Code | undefined
      let error = ''
      let finished = false
      let finalText = ''
      let streamed = ''
      let bytes = 0
      let observedSession = ''
      let selectedModel = ''
      const stop = (why: string, code?: Code) => {
        if (error) return
        cause =
          code ??
          (why === toolBlocked
            ? 'TOOL_DENIED'
            : why === mismatch
              ? 'MODEL_MISMATCH'
              : why === cancelled
                ? 'CANCELLED'
                : 'STREAM_INVALID_EVENT')
        error = why
        try {
          child.kill('SIGKILL')
        } catch {
          /* 进程可能已经退出。 */
        }
      }
      const abort = () => stop(cancelled)
      this.stopActive = abort
      const emit = (text: string) => {
        if (!text || error) return
        streamed += text
        if (Buffer.byteLength(streamed) > maxText) return stop(failed)
        try {
          input.delta(text)
        } catch {
          stop(failed)
        }
      }
      const checkModel = (values: string[]) => {
        for (const value of values) if (value && value !== input.model) return stop(mismatch)
      }
      const capture = (source: Packet) => {
        const value = sessionValue(source)
        if (!value) return
        if (!sessionPattern.test(value)) return stop(mismatch)
        if (this.sessionId && value !== this.sessionId) return stop(mismatch)
        if (observedSession && value !== observedSession) return stop(mismatch)
        observedSession = value
      }
      const active = () => noteActivity(this.host, input)
      const handleUpdate = (source: Packet, update: Packet) => {
        capture(source)
        capture(update)
        checkModel(modelValues(update))
        const kind = normalize(update.sessionUpdate ?? update.session_update ?? update.type)
        // 初始化时先发默认模型，加载完 agent 后才发 --model 指定的值。
        if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
          for (const row of update.configOptions) {
            if (record(row) && row.id === 'model') {
              if (typeof row.currentValue !== 'string' || !row.currentValue) return stop(mismatch)
              selectedModel = row.currentValue
            }
          }
          if (!error) active()
          return
        }
        if (kind === 'agent_message_chunk' || kind === 'tool_call' || kind === 'tool_call_update')
          checkModel([selectedModel])
        if (error) return
        if (kind === 'tool_call' || kind === 'tool_call_update') {
          const name = toolName(update, kind === 'tool_call')
          if (kind === 'tool_call') {
            if (!name || !allowedTool(name)) return stop(toolBlocked)
          } else if (name && !allowedTool(name)) {
            return stop(toolBlocked)
          }
          active()
          return
        }
        active()
        if (kind === 'agent_message_chunk') {
          if (typeof update.text === 'string') emit(update.text)
          for (const text of textBlocks(update.content)) emit(text)
          return
        }
        if (kind === 'agent_thought_chunk') {
          if (
            (typeof update.text === 'string' && update.text.trim()) ||
            textBlocks(update.content).some((s) => s.trim())
          )
            input.progress?.()
          return
        }
        if (kind === 'user_message_chunk' || kind === 'plan') return
      }
      const handleEvent = (value: Packet) => {
        if (error) return
        if (finished) return stop(failed)
        if (value.jsonrpc === '2.0' && typeof value.method === 'string') {
          if (value.method === 'session/request_permission') return stop(toolBlocked)
          if (value.method === 'session/update' && record(value.params)) {
            const params = value.params
            const update = record(params.update) ? params.update : params
            handleUpdate(params, update)
            return
          }
          if (value.method.startsWith('_kiro.') || value.method.startsWith('_session/')) {
            active()
            return
          }
          return stop(failed)
        }
        const type = typeof value.type === 'string' ? value.type : ''
        const data = record(value.data) ? value.data : {}
        if (type === 'runStarted') {
          capture(data)
          checkModel(modelValues(data))
          if (error) return
          const engine = lower(data.engine)
          if (engine && !/^v?3$/.test(engine)) return stop(mismatch)
          const trust = data.workspaceTrust
          if (record(trust)) {
            if (trust.trust !== 'trusted' || trust.source !== 'flag') return stop(mismatch)
          } else if (trust !== 'trusted') return stop(mismatch)
          active()
          return
        }
        if (type === 'sandboxStatus' || type === 'metadata') {
          capture(data)
          checkModel(modelValues(data))
          if (error) return
          active()
          return
        }
        if (type === 'sessionUpdate') {
          const update = record(data.update)
            ? data.update
            : record(data.params) && record(data.params.update)
              ? data.params.update
              : data
          handleUpdate(data, update)
          return
        }
        if (type === 'runFinished') {
          capture(data)
          checkModel([selectedModel])
          checkModel(modelValues(data))
          const status = lower(data.status).replace(/_/g, '')
          const stopReason = lower(data.stopReason ?? data.stop_reason).replace(/_/g, '')
          if (
            ['interrupted', 'cancelled', 'canceled'].includes(status) ||
            ['interrupted', 'cancelled', 'canceled'].includes(stopReason)
          )
            return stop(cancelled)
          if (
            ['failed', 'error', 'errored'].includes(status) ||
            ['error', 'failed'].includes(stopReason)
          )
            return stop(failed)
          if (
            status &&
            !['completed', 'complete', 'success', 'succeeded', 'ok', 'finished'].includes(status)
          )
            return stop(failed)
          if (
            stopReason &&
            !['endturn', 'stop', 'length', 'maxtokens', 'completed', 'success', 'end'].includes(
              stopReason
            )
          )
            return stop(failed)
          if (typeof data.finalText === 'string') finalText = data.finalText
          if (!error) active()
          finished = true
          return
        }
        if (type === 'runError') {
          capture(data)
          checkModel(modelValues(data))
          if (/cancel|interrupt/.test(lower(data.stage))) return stop(cancelled)
          return stop(failed)
        }
        if (type === 'workflowEvent' || type === 'cloudSession' || type === 'vpcConnection') {
          active()
          return
        }
        if (/^(?:runInterrupted|runCancelled|runCanceled|interrupted|cancelled|canceled)$/i.test(type))
          return stop(cancelled)
        return stop(failed)
      }
      const handleLine = (raw: string) => {
        if (!raw.trim() || error) return
        let value: unknown
        try {
          value = JSON.parse(raw)
        } catch {
          return stop(failed, 'STREAM_INVALID_JSON')
        }
        if (!record(value)) return stop(failed)
        handleEvent(value)
        if (!error) trace?.note({ last: 'rpc' })
      }
      const read = lineReader(maxLine, handleLine)
      child.on('error', () => stop(failed, 'PROCESS_START'))
      child.stdin.on('error', () => stop(failed, 'PROCESS_INPUT'))
      child.stderr.resume()
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        if (error) return
        bytes += Buffer.byteLength(chunk)
        if (bytes > maxOutput) return stop(failed, 'STREAM_TOO_LARGE')
        try {
          read(chunk)
        } catch {
          stop(failed)
        }
      })
      child.once('close', (code, signal) => {
        this.stopActive = undefined
        if (this.child === child) this.child = undefined
        input.signal.removeEventListener('abort', abort)
        if (!error) {
          try {
            read('\n')
          } catch {
            stop(failed)
          }
        }
        if (input.signal.aborted) return reject(new AgentError(cancelled))
        if (error || code !== 0 || !finished)
          trace?.fail(
            cause ?? (code === 3 ? 'MCP_FAILED' : code !== 0 ? 'PROCESS_EXITED' : 'RESULT_MISSING'),
            {
              exit: code ?? undefined,
              signal: signal ?? undefined,
              stoppedBy: error ? 'plugin' : 'process'
            }
          )
        if (error) return reject(new AgentError(error))
        if (code === 3) return reject(new AgentError(mcpFailed))
        if (code !== 0 || !finished) return reject(new AgentError(failed))
        let rest = ''
        if (finalText && finalText.length > streamed.length && finalText.startsWith(streamed))
          rest = finalText.slice(streamed.length)
        else if (!streamed && finalText) rest = finalText
        if (rest) {
          streamed += rest
          try {
            input.delta(rest)
          } catch {
            return reject(new AgentError(failed))
          }
        }
        if (observedSession) this.sessionId = observedSession
        this.hasContext = true
        resolve()
      })
      input.signal.addEventListener('abort', abort, { once: true })
      try {
        child.stdin.end(input.text)
        trace?.note({ delivered: true })
      } catch {
        stop(failed)
      }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.stopActive?.()
    this.server.close()
    const root = this.root
    void this.settled.then(async () => {
      if (root)
        await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => {})
    })
  }
}

export async function openKiro(host: Host, options: KiroChatOptions): Promise<WorkChat> {
  const chat = new KiroChat(host, options)
  try {
    await chat.start()
    return chat
  } catch (e) {
    chat.close()
    throw e
  }
}
