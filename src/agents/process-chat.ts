import { fault, type Fault } from '../core/diagnostics.ts'
import { systemCode } from '../core/runtime-io.ts'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkMcp } from '../antigravity/mcp.ts'
import { lineReader } from '../core/lines.ts'
import { AgentError, type TextAgent, type WorkChat } from './types.ts'

export type Host = Parameters<NonNullable<TextAgent['open']>>[0]
export type Input = Parameters<WorkChat['send']>[0]
export type Packet = Record<string, unknown>
export const noteActivity = (host: Host, input?: Input) => {
  const notify = input?.activity ?? host.activity
  notify?.()
}
export type Run = {
  input: Input
  stop: string
  mismatched: boolean
  aborting: boolean
  cancelInterrupt?: () => void
  finish: (error?: string) => void
}
export const record = (x: unknown): x is Packet => !!x && typeof x === 'object' && !Array.isArray(x)

const maxLine = 32 * 1024 * 1024

// 智能体进程随对话存活，逐行收发 JSON。目录为空的工作目录、四个工作机工具和进程一起创建、一起清理。
export abstract class ProcessChat implements WorkChat {
  protected readonly host: Host
  protected readonly root: string
  protected readonly cwd: string
  protected readonly server: WorkMcp
  protected run?: Run
  protected closed = false
  protected opened = false
  private cause?: Fault
  private readonly failed: string
  private readonly cancelled: string
  private child?: ChildProcessWithoutNullStreams
  private pending = new Map<string, (reply?: Packet, error?: Error) => void>()
  private settled: Promise<unknown> = Promise.resolve()

  constructor(host: Host, name: string, messages: { failed: string; cancelled: string }) {
    this.host = host
    this.failed = messages.failed
    this.cancelled = messages.cancelled
    this.root = realpathSync.native(mkdtempSync(join(tmpdir(), `bridge-${name}-chat-`)))
    this.cwd = join(this.root, 'work')
    mkdirSync(this.cwd, { mode: 0o700 })
    this.server = new WorkMcp(host.tool, host.trace, host.activity)
  }

  protected abstract handle(message: Packet): void
  // 切换到本轮的模型与强度，并核对结果。
  protected abstract prepare(input: Input): Promise<void>
  // 智能体开始处理后完成。更早的中止请求不会起作用。
  protected abstract submit(input: Input): Promise<unknown>
  protected abstract interrupt(): Promise<unknown>

  protected launch(binary: string, args: string[], env: NodeJS.ProcessEnv) {
    if (this.closed) throw new AgentError(this.cancelled)
    const child = (this.child = spawn(binary, args, {
      cwd: this.cwd,
      env,
      windowsHide: true,
      shell: false,
      stdio: 'pipe'
    }))
    child.once('close', (code, signal) => this.exited(code, signal))
    child.on('error', (e) => this.kill(fault('PROCESS_START', { systemCode: systemCode(e) })))
    child.stdout.on('error', () => this.kill(fault('PROCESS_OUTPUT')))
    child.stderr.on('error', () => this.kill(fault('PROCESS_OUTPUT')))
    child.stdin.on('error', () => this.kill(fault('PROCESS_INPUT')))
    child.stderr.resume()
    const read = lineReader(maxLine, (line) => {
      if (!line.trim()) return
      const value: unknown = JSON.parse(line)
      if (!record(value)) throw Error()
      this.handle(value)
      this.host.trace?.()?.note({ last: 'rpc' })
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      try {
        read(chunk)
      } catch (e) {
        this.kill(
          fault(
            e instanceof SyntaxError
              ? 'STREAM_INVALID_JSON'
              : e instanceof Error && e.message === '单行数据过长。'
                ? 'STREAM_TOO_LARGE'
                : 'STREAM_INVALID_EVENT'
          )
        )
      }
    })
  }

  protected write(data: Packet) {
    if (!this.child || this.closed) throw new AgentError(this.failed)
    this.child.stdin.write(JSON.stringify(data) + '\n')
  }

  // RPC 和握手共用本轮的看门狗。只有匹配的回包才能续时。
  protected request(id: string, data: Packet, activity?: () => void): Promise<Packet> {
    return new Promise((resolve, reject) => {
      const finish = (reply?: Packet, error?: Error) => {
        if (!this.pending.delete(id)) return
        if (!reply) return reject(error ?? this.cause ?? new AgentError(this.failed))
        activity?.()
        resolve(reply)
      }
      this.pending.set(id, finish)
      // 有些 CLI 先通知本轮结束，不再答复中断命令。
      if (this.run?.aborting) this.run.cancelInterrupt = () => finish()
      try {
        this.write(data)
      } catch (e) {
        finish(undefined, e instanceof Error ? e : undefined)
      }
    })
  }
  private cancelPending() {
    const error = new AgentError(this.cancelled)
    for (const finish of this.pending.values()) finish(undefined, error)
  }
  protected answer(id: unknown, reply?: Packet) {
    this.pending.get(String(id))?.(reply)
  }
  // 优先本轮回调；回退主机会话回调时用 live 阻止过期回包刷新下一轮。
  protected activityFor(input: Input, live: () => boolean = () => true) {
    const callback = input.activity ?? this.host.activity
    return callback ? () => (live() ? callback() : undefined) : undefined
  }

  // 应答可能晚于结算到达，只能结束发起中止的那一轮。
  protected abort(run: Run) {
    if (this.run !== run || run.aborting) return
    run.aborting = true
    this.interrupt().then(
      () => run.finish(this.cancelled),
      () => {
        if (this.run === run) this.kill(fault('CANCELLED', { stoppedBy: 'user' }))
        run.finish(this.cancelled)
      }
    )
  }

  async send(input: Input) {
    await this.settled
    input.signal.throwIfAborted()
    if (this.closed) throw new AgentError(this.failed)
    // 会话内设置属于本轮，活动中断时解除悬挂等待，不按固定时限结束进程。
    const prepareAbort = () => this.cancelPending()
    input.signal.addEventListener('abort', prepareAbort, { once: true })
    try {
      await this.prepare(input)
    } finally {
      input.signal.removeEventListener('abort', prepareAbort)
    }
    input.signal.throwIfAborted()
    let run!: Run
    const done = new Promise<void>((resolve, reject) => {
      run = {
        input,
        stop: '',
        mismatched: false,
        aborting: false,
        finish: (error) => {
          if (this.run !== run) return
          this.run = undefined
          run.cancelInterrupt?.()
          if (error && run.mismatched)
            this.host.trace?.()?.fail('MODEL_MISMATCH', { stoppedBy: 'plugin' })
          if (error) reject(new AgentError(error))
          else resolve()
        }
      }
    })
    this.run = run
    this.settled = done.catch(() => {})
    const trace = this.host.trace?.()
    trace?.note({ mode: 'mcp', stage: 'rpc' })
    let accepted = false
    this.submit(input).then(
      () => {
        accepted = true
        trace?.note({ delivered: true, stage: 'stream' })
        if (this.run === run && !input.signal.aborted) input.steerReady?.()
      },
      () => run.finish(this.failed)
    )
    const abort = () => {
      if (this.run !== run) return
      if (accepted) return this.abort(run)
      // 提交尚未被确认时中止，解除等待并结束进程，避免悬挂的提交一直占用本轮。
      this.cancelPending()
      run.finish(this.cancelled)
      this.kill(fault('CANCELLED', { stoppedBy: 'user' }))
    }
    input.signal.addEventListener('abort', abort, { once: true })
    try {
      await done
    } finally {
      input.signal.removeEventListener('abort', abort)
    }
  }

  protected kill(reason: Fault = fault('STREAM_INVALID_EVENT')) {
    this.cause ??= reason
    this.child?.kill('SIGKILL')
  }

  private exited(exit?: number | null, signal?: string | null) {
    const lost = this.opened && !this.closed
    // 启动握手尚未完成时没有已打开的会话可通知，先保存首因再解除 RPC 等待。
    if (!this.opened && !this.closed && this.child) {
      this.cause = fault(this.cause?.code ?? 'PROCESS_EXITED', {
        stage: 'handshake',
        exit: exit ?? undefined,
        signal: signal ?? undefined,
        stoppedBy: this.cause ? 'plugin' : 'process',
        delivered: false,
        ...this.cause?.details
      })
      this.host.trace?.()?.fail(this.cause.code, this.cause.details)
    }
    this.closed = true
    this.server.close()
    for (const finish of this.pending.values()) finish()
    this.run?.finish(this.failed)
    void rm(this.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => {})
    if (lost)
      this.host.lost(
        fault(this.cause?.code ?? 'PROCESS_EXITED', {
          exit: exit ?? undefined,
          signal: signal ?? undefined,
          stoppedBy: this.cause ? 'plugin' : 'process',
          canContinue: false,
          ...this.cause?.details
        })
      )
  }

  close() {
    if (this.closed) return
    const child = this.child
    if (!child) return this.exited()
    this.closed = true
    this.server.close()
    child.stdin.end()
    const timer = setTimeout(() => this.kill(), 1200)
    timer.unref()
    child.once('close', () => clearTimeout(timer))
  }
}

export async function opened<T extends WorkChat & { start: () => Promise<void> }>(
  chat: T,
  signal?: AbortSignal
): Promise<T> {
  const close = () => chat.close()
  try {
    signal?.throwIfAborted()
    signal?.addEventListener('abort', close, { once: true })
    await chat.start()
    signal?.throwIfAborted()
    return chat
  } catch (e) {
    chat.close()
    throw e
  } finally {
    signal?.removeEventListener('abort', close)
  }
}
