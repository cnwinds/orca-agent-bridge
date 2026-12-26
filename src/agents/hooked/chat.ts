import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { lineReader } from '../../core/lines.ts'
import { HookUnavailable, type WorkChat } from '../types.ts'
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
  private running?: Promise<void>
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
    if (this.closed || this.running || input.images?.length) throw Error()
    input.signal.throwIfAborted()
    try {
      this.running = this.run(input)
      await this.running
    } catch (e) {
      if (input.signal.aborted || this.closed) throw e
      this.close()
      if (!this.submitted) throw new HookUnavailable()
      this.host.lost()
      throw Error('原生会话已中断。')
    } finally {
      this.running = undefined
      this.cancel = undefined
    }
  }
  private async run(input: Input) {
    const { dir, profile, launch } = this.config
    if (!verified(dir, profile)) throw Error()
    const channel = new HookChannel(
      this.host,
      this.files,
      profile,
      () => this.cancel?.(),
      this.config.dispatch
    )
    try {
      const address = await channel.listen()
      input.signal.throwIfAborted()
      if (this.closed) throw Error()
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
      let failed = false,
        delivered = false,
        size = 0
      const stop = (this.cancel = () => {
        if (failed) return
        failed = true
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
      })
      const timer = setTimeout(stop, 15000)
      const total = setTimeout(stop, 30 * 60 * 1000)
      const read = lineReader(16 * 1024 * 1024, (line) => {
        if (failed || !line.trim()) return
        const packet: unknown = JSON.parse(line)
        if (!delivered || !record(packet)) throw Error()
        spec.packet(packet)
      })
      child.on('error', stop)
      child.stdin.on('error', stop)
      child.stderr.resume()
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (part: string) => {
        if (failed) return
        size += Buffer.byteLength(part)
        if (size > 128 * 1024 * 1024) return stop()
        try {
          read(part)
        } catch {
          stop()
        }
      })
      channel.onReady(() => {
        if (delivered || failed || this.closed || input.signal.aborted) throw Error()
        clearTimeout(timer)
        this.submitted = delivered = true
        child.stdin.end(spec.prompt)
      })
      input.signal.addEventListener('abort', stop, { once: true })
      if (input.signal.aborted) stop()
      child.once('close', (code) => {
        clearTimeout(timer)
        clearTimeout(total)
        input.signal.removeEventListener('abort', stop)
        if (failed || this.closed || !delivered || code !== 0) return reject(Error())
        try {
          read('\n')
          spec.finish()
          resolve()
        } catch {
          reject(Error())
        }
      })
    })
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.cancel?.()
    const clean = () =>
      rm(this.root, { force: true, recursive: true, maxRetries: 10, retryDelay: 150 }).catch(() => {})
    if (this.running) void this.running.then(clean, clean)
    else void clean()
  }
}
