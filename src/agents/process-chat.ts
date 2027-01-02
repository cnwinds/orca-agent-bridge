import { fault, type Code, type Fault } from '../core/diagnostics.ts'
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
export type Run = {
  input: Input
  stop: string
  // 由桥结束本轮的原因。会话仍可继续。
  refused?: { code: Code; message: string }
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
    // 进程跨轮存活。已取消或被拒绝的那一轮不能再操作工作机，也不能借用下一轮的编号。
    this.server = new WorkMcp(async (tool, args) => {
      const run = this.run
      if (!run || run.refused || run.input.signal.aborted) throw Error('This turn has ended.')
      return host.tool(tool, args)
    }, host.trace)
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
    // 输入或输出管道断开后无法再与进程通信。日志管道不影响对话。
    child.stdout.on('error', () => this.kill(fault('PROCESS_OUTPUT')))
    child.stdin.on('error', () => this.kill(fault('PROCESS_INPUT')))
    child.stderr.on('error', () => {})
    child.stderr.resume()
    const read = lineReader(
      maxLine,
      (line) => {
        const value: unknown = JSON.parse(line)
        if (!record(value)) throw Error()
        this.handle(value)
        this.host.trace?.()?.note({ last: 'rpc' })
      },
      (code) => this.host.trace?.()?.warn(code)
    )
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', read)
  }

  protected write(data: Packet) {
    if (!this.child || this.closed) throw new AgentError(this.failed)
    this.child.stdin.write(JSON.stringify(data) + '\n')
  }

  protected request(id: string, data: Packet): Promise<Packet> {
    return new Promise((resolve, reject) => {
      const finish = (reply?: Packet, error?: Error) => {
        if (!this.pending.delete(id)) return
        if (reply) resolve(reply)
        else reject(error ?? this.cause ?? new AgentError(this.failed))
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

  // 应答可能晚于结算到达，只能结束发起中止的那一轮。
  // 智能体没有接受中止时等它自己结束本轮，下一条消息排在其后，避免两轮的输出混在一起。
  protected abort(run: Run) {
    if (this.run !== run || run.aborting) return
    run.aborting = true
    this.interrupt().then(
      () => run.finish(this.cancelled),
      () => {
        if (this.run !== run) return
        // 隔离或模型已不符合要求，又无法中断，只能结束进程。
        if (run.refused) return this.kill(fault(run.refused.code))
        run.aborting = false
        this.host.trace?.()?.warn('AGENT_RPC_FAILED', { stage: 'rpc' })
      }
    )
  }

  // 结束本轮并说明原因，不影响会话。
  protected refuse(run: Run, code: Code, message: string) {
    run.refused ??= { code, message }
    this.abort(run)
  }

  async send(input: Input) {
    input.signal.throwIfAborted()
    // 上一轮取消后智能体一直没有停下，用户又取消了排在后面的这条消息，只能结束进程。
    const stuck = () => this.kill(fault('CANCELLED', { stoppedBy: 'user' }))
    input.signal.addEventListener('abort', stuck, { once: true })
    await this.settled
    input.signal.removeEventListener('abort', stuck)
    input.signal.throwIfAborted()
    if (this.closed) throw new AgentError(this.failed)
    // 会话内设置属于本轮，用户中止时解除等待。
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
        aborting: false,
        finish: (error) => {
          if (this.run !== run) return
          this.run = undefined
          run.cancelInterrupt?.()
          if (run.refused) {
            this.host.trace?.()?.fail(run.refused.code, { stoppedBy: 'plugin' })
            reject(new AgentError(run.refused.message))
          } else if (error) reject(new AgentError(error))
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
        if (input.signal.aborted) this.abort(run)
        else if (this.run === run) input.steerReady?.()
      },
      () => run.finish(this.failed)
    )
    // 提交得到确认前中止不会生效，等确认后立即中止。
    const abort = () => {
      if (accepted) this.abort(run)
    }
    input.signal.addEventListener('abort', abort, { once: true })
    try {
      await done
    } finally {
      input.signal.removeEventListener('abort', abort)
    }
  }

  private kill(reason: Fault) {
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
    const timer = setTimeout(() => child.kill('SIGKILL'), 1200)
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
