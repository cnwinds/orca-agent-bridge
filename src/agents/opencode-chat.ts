import type { Code } from '../core/diagnostics.ts'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkMcp } from '../antigravity/mcp.ts'
import { lineReader } from '../core/lines.ts'
import type { Counts } from '../core/meter.ts'
import { record, type Host, type Input, type Packet } from './process-chat.ts'
import { AgentError, type WorkChat } from './types.ts'

export type OpenCodeChatOptions = {
  binary: string
  // 按 MCP 地址生成受控配置，只放行设备桥的工具。
  context: (url: string) => { root: string; env: NodeJS.ProcessEnv }
  check: (
    env: NodeJS.ProcessEnv,
    model: string,
    effort: string | undefined,
    query: Pick<Input, 'signal'>
  ) => Promise<void>
  usage: (tokens: Packet) => Counts | undefined
  messages: { failed: string; cancelled: string }
  spawn?: typeof spawn
}

// OpenCode 每轮启动一次命令，对话保存在它自己的会话记录里，结束时删除这条记录。
export class OpenCodeChat implements WorkChat {
  private readonly host: Host
  private readonly options: OpenCodeChatOptions
  private readonly spawnProcess: typeof spawn
  private readonly server: WorkMcp
  private readonly root: string
  private readonly cwd: string
  private context?: ReturnType<OpenCodeChatOptions['context']>
  private session = ''
  private readonly checked = new Set<string>()
  private closed = false
  private readonly closing = new AbortController()
  private stop?: () => void
  private settled: Promise<unknown> = Promise.resolve()

  constructor(host: Host, options: OpenCodeChatOptions) {
    this.host = host
    this.options = options
    this.spawnProcess = options.spawn ?? spawn
    this.root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-opencode-chat-')))
    this.cwd = join(this.root, 'work')
    mkdirSync(this.cwd, { mode: 0o700 })
    this.server = new WorkMcp(host.tool, host.trace)
  }

  async start({ model, effort, openingSignal }: Host) {
    this.context = this.options.context(await this.server.listen())
    await this.check(model, effort, openingSignal)
  }

  private async check(model: string, effort?: string, parent?: AbortSignal) {
    const key = model + '\n' + (effort ?? '')
    if (!this.context || this.checked.has(key)) return
    const signal = parent ? AbortSignal.any([parent, this.closing.signal]) : this.closing.signal
    await this.options.check(this.context.env, model, effort, { signal })
    signal.throwIfAborted()
    this.checked.add(key)
  }

  async send(input: Input) {
    await this.settled
    input.signal.throwIfAborted()
    if (this.closed || !this.context) throw new AgentError(this.options.messages.failed)
    await this.check(input.model, input.effort, input.signal)
    if (this.closed) throw new AgentError(this.options.messages.cancelled)
    input.signal.throwIfAborted()
    const done = this.turn(input, this.context.env)
    this.settled = done.catch(() => {})
    await done
  }

  private turn(input: Input, env: NodeJS.ProcessEnv): Promise<void> {
    const { failed, cancelled } = this.options.messages
    const args = ['run', '--format', 'json', '--agent', 'bridge', '--model', input.model, '--pure']
    if (input.effort) args.push('--variant', input.effort)
    if (this.session) args.push('--session', this.session)
    return new Promise((resolve, reject) => {
      const child = this.spawnProcess(this.options.binary, args, {
        cwd: this.cwd,
        env,
        windowsHide: true,
        shell: false,
        stdio: 'pipe'
      })
      const trace = this.host.trace?.()
      trace?.note({ stage: 'stream', mode: 'mcp' })
      let cause: Code | undefined
      let error = ''
      let finished = false
      const stop = (why: string, code: Code = 'REQUEST_FAILED') => {
        if (error) return
        cause = code
        error = why
        child.kill('SIGKILL')
      }
      const abort = () => stop(cancelled)
      this.stop = abort
      const handle = (msg: Packet) => {
        const rawSession = typeof msg.sessionID === 'string' ? msg.sessionID : ''
        const sessionID = /^ses_[a-zA-Z0-9]+$/.test(rawSession) ? rawSession : ''
        if (rawSession && (!sessionID || (this.session && sessionID !== this.session))) return
        if (sessionID) this.session ||= sessionID
        const part = record(msg.part) ? msg.part : {}
        if (msg.type === 'error') return stop(failed)
        // 其他工具均已关闭，误用时 OpenCode 会自行拒绝。确实执行了才说明配置没有生效。
        if (msg.type === 'tool_use' && !String(part.tool).startsWith('bridge_')) {
          const ran = part.tool !== 'invalid' && !(record(part.state) && part.state.status === 'error')
          if (ran) return stop(failed, 'TOOL_DENIED')
          trace?.warn('TOOL_DENIED', {
            stage: 'tool',
            tool: 'other',
            toolPhase: 'denied',
            toolReason: 'unknown_tool'
          })
        }
        if (msg.type === 'text' && typeof part.text === 'string') input.delta(part.text)
        else if (msg.type === 'reasoning' && typeof part.text === 'string' && part.text.trim())
          input.progress?.()
        else if (msg.type === 'step_finish') {
          const usage = record(part.tokens) && this.options.usage(part.tokens)
          if (usage) input.usage?.(usage)
          finished = part.reason === 'stop' || part.reason === 'length'
        }
      }
      child.on('error', () => stop(failed, 'PROCESS_START'))
      child.stdin.on('error', () => stop(failed, 'PROCESS_INPUT'))
      child.stderr.resume()
      child.stdout.setEncoding('utf8')
      const read = lineReader(
        32 * 1024 * 1024,
        (line) => {
          if (error) return
          const value: unknown = JSON.parse(line)
          if (!record(value)) throw Error()
          handle(value)
          trace?.note({ last: 'rpc' })
        },
        (code) => trace?.warn(code)
      )
      child.stdout.on('data', read)
      child.once('close', (code, signal) => {
        this.stop = undefined
        // 最后一行可能没有换行。
        read('\n')
        input.signal.removeEventListener('abort', abort)
        if (!input.signal.aborted && (error || code !== 0 || !finished))
          trace?.fail(cause ?? (code !== 0 ? 'PROCESS_EXITED' : 'RESULT_MISSING'), {
            exit: code ?? undefined,
            signal: signal ?? undefined,
            stoppedBy: error ? 'plugin' : 'process'
          })
        if (error || code !== 0 || !finished) reject(new AgentError(error || failed))
        else resolve()
      })
      input.signal.addEventListener('abort', abort, { once: true })
      child.stdin.end(input.text)
      trace?.note({ delivered: true })
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.closing.abort()
    this.stop?.()
    this.server.close()
    void this.settled.then(async () => {
      await this.forget()
      for (const dir of [this.root, this.context?.root])
        if (dir)
          await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => {})
    })
  }

  private forget() {
    const { session, context } = this
    if (!session || !context) return
    return new Promise<void>((resolve) => {
      const child = this.spawnProcess(this.options.binary, ['session', 'delete', session, '--pure'], {
        cwd: this.cwd,
        env: context.env,
        windowsHide: true,
        shell: false,
        stdio: 'ignore',
        timeout: 15000
      })
      child.once('error', () => resolve())
      child.once('close', () => resolve())
    })
  }
}

export async function openOpenCode(host: Host, options: OpenCodeChatOptions) {
  const chat = new OpenCodeChat(host, options)
  try {
    await chat.start(host)
    return chat
  } catch (e) {
    chat.close()
    throw e
  }
}
