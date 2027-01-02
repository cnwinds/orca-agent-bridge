import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { lineReader } from '../../core/lines.ts'
import { Fault, fault } from '../../core/diagnostics.ts'
import { AgentError, HookUnavailable, type WorkChat } from '../types.ts'
import { record, type Host, type Input, type Packet } from '../process-chat.ts'
import { HookChannel, WorkFiles, type Dispatch } from './channel.ts'
import { preload } from './preload.ts'
import { verified, type Profile } from './profiles.ts'

type Launch = {
  binary: string
  args: string[]
  env: NodeJS.ProcessEnv
  verbatim?: boolean
  prompt: string
  packet: (p: Packet) => void
  finish: () => void
}
type Config = {
  dispatch?: Dispatch
  dir: string
  profile: Profile
  source: string
  launch: (root: string, cwd: string, script: string, channel: HookChannel, input: Input) => Launch
}

// 进程和一次性端口只属于当前轮次，私有状态与摘要属于当前会话。
export class HookedChat implements WorkChat {
  private readonly host: Host
  private readonly config: Config
  private readonly files: WorkFiles
  private readonly root: string
  private readonly cwd: string
  private readonly script: string
  private closed = false
  private submitted = false
  private settled: Promise<unknown> = Promise.resolve()
  private cancel?: () => void
  constructor(host: Host, config: Config) {
    if (!host.workspace || !verified(config.dir, config.profile)) throw new HookUnavailable()
    this.host = host
    this.config = config
    this.files = new WorkFiles(host)
    this.root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-session-')))
    this.cwd = join(this.root, 'empty')
    this.script = join(this.root, 'bridge.cjs')
    try {
      if (/["\r\n*]/.test(this.root)) throw Error()
      mkdirSync(this.cwd, { mode: 0o700 })
      writeFileSync(this.script, preload(config.dir, config.profile, config.source), {
        flag: 'wx',
        mode: 0o600
      })
    } catch {
      this.close()
      throw new HookUnavailable()
    }
  }
  async send(input: Input) {
    await this.settled
    input.signal.throwIfAborted()
    if (this.closed || input.images?.length) throw Error()
    const running = this.run(input)
    this.settled = running.catch(() => {})
    try {
      await running
    } catch (e) {
      // 首条消息尚未交付时可以改用文本通道。此后失败只结束本轮，会话保留。
      if (this.submitted || input.signal.aborted || this.closed) throw e
      this.close()
      if (e instanceof Fault) this.host.trace?.()?.warn(e.code, e.details)
      throw new HookUnavailable()
    }
  }
  private async run(input: Input) {
    const { dir, profile, launch } = this.config
    this.host.trace?.()?.note({ cli: profile.version, stage: 'handshake', mode: 'native' })
    if (!verified(dir, profile)) throw fault('HOOK_REJECTED', { stage: 'handshake' })
    const channel = new HookChannel(
      this.host,
      this.files,
      profile,
      () => this.cancel?.(),
      this.config.dispatch
    )
    try {
      const address = await channel.listen().catch(() => {
        throw fault('EXECUTOR_FAILED', { stage: 'connect' })
      })
      input.signal.throwIfAborted()
      if (this.closed) throw fault('INTERRUPTED')
      const spec = launch(this.root, this.cwd, this.script, channel, input)
      const child = spawn(spec.binary, spec.args, {
        cwd: this.cwd,
        env: { ...spec.env, BRIDGE_CHANNEL: address },
        stdio: 'pipe',
        windowsHide: true,
        windowsVerbatimArguments: spec.verbatim,
        shell: false
      })
      await this.drive(input, spec, child, channel)
    } finally {
      channel.close()
    }
  }
  private drive(
    input: Input,
    spec: Launch,
    child: ChildProcessWithoutNullStreams,
    channel: HookChannel
  ) {
    return new Promise<void>((resolve, reject) => {
      const trace = this.host.trace?.()
      let delivered = false
      let cause: Fault | AgentError | undefined
      const stop = (reason: Fault | AgentError) => {
        if (cause) return
        cause = reason
        channel.close()
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
        if (!spec.verbatim) {
          child.kill('SIGKILL')
          return
        }
        execFile(
          join(dirname(spec.binary), 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 4500 },
          () => {
            if (child.exitCode === null) child.kill()
          }
        )
      }
      // 适配器用固定错误表示本轮已有明确结论，其他异常只说明这一条无法识别。
      const attempt = (work: () => void) => {
        try {
          work()
        } catch (e) {
          if (!(e instanceof Fault || e instanceof AgentError)) throw e
          stop(e)
        }
      }
      this.cancel = () =>
        stop(fault(this.closed ? 'INTERRUPTED' : 'HOOK_REJECTED', { stoppedBy: 'plugin' }))
      const abort = () => stop(fault('CANCELLED', { stoppedBy: 'user' }))
      const read = lineReader(
        16 * 1024 * 1024,
        (line) => {
          if (cause) return
          const packet: unknown = JSON.parse(line)
          if (!record(packet)) throw Error()
          attempt(() => spec.packet(packet))
          const { type } = packet
          trace?.note({ last: type === 'system' ? 'init' : typeof type === 'string' ? type : 'other' })
        },
        (code) => trace?.warn(code)
      )
      // 进程退出后由 close 事件收尾，管道错误不单独处理。
      child.on('error', () => stop(fault('PROCESS_START')))
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => {})
      child.stderr.resume()
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', read)
      channel.onReady(() => {
        if (cause || this.closed || input.signal.aborted) throw Error()
        this.submitted = delivered = true
        trace?.note({ delivered: true, last: 'handshake', stage: 'stream' })
        child.stdin.end(spec.prompt)
      })
      input.signal.addEventListener('abort', abort, { once: true })
      if (input.signal.aborted) abort()
      child.once('close', (code, signal) => {
        input.signal.removeEventListener('abort', abort)
        this.cancel = undefined
        const stoppedBy = cause ? 'plugin' : 'process'
        read('\n')
        if (!cause && delivered && code === 0) attempt(spec.finish)
        if (!cause && delivered && code === 0) return resolve()
        if (cause instanceof AgentError) return reject(cause)
        reject(
          fault(cause?.code ?? 'PROCESS_EXITED', {
            exit: code ?? undefined,
            signal: signal ?? undefined,
            delivered,
            canContinue: true,
            stoppedBy,
            ...cause?.details
          })
        )
      })
    })
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.cancel?.()
    void this.settled.then(() =>
      rm(this.root, { force: true, recursive: true, maxRetries: 10, retryDelay: 150 }).catch(() => {})
    )
  }
}
