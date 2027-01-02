import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { CommandEvent } from '../core/api.ts'
import { CommandOutputs, outputPath } from '../core/command-output.ts'
import { VerifiedOutput } from '../core/verified-output.ts'
import { distribution, verifiedLauncher, type NativeInstall } from '../native/install.ts'
import { ordinaryPart, prepareEdit } from '../core/edit.ts'
import { allowedFile, LocalExecutor, type Ask } from '../core/executor.ts'
import { usableRoot } from '../core/platform.ts'
import { isWorkOp, locateRg, runWorkOp, WorkOpError, type ShellResult } from '../core/work-ops.ts'

type Options = {
  binary: string
  workspace: string
  fullAccess: boolean
  // 用户在本轮中途授权完全访问时返回真，收回后立即返回假。
  elevated?: () => boolean
  active: () => boolean
  request: (a: Ask, answer: (ok: boolean, expired?: boolean) => void) => void
  event: (e: CommandEvent) => void
  // 未指定时自动查找 rg，null 强制使用 Node 搜索实现。
  rg?: string | null
  outputLauncher?: Pick<NativeInstall, 'source' | 'digest'>
}
export class ToolError extends Error {
  readonly reason: string
  constructor(message: string, reason = 'invalid_request') {
    super(message)
    this.reason = reason
  }
}
const argumentsFor = new Map([
  ['run_command', ['command']],
  ['write_file', ['path', 'content']],
  ['read_file', ['path']],
  ['list_files', ['path']]
])
const limit = 1024 * 1024
const hidden = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/
const uri = (path: string) => pathToFileURL(path).href
const cancelled = '工具调用已取消或工作区授权已失效。'
function target(root: string, path: string, directory = false) {
  if (directory && path === '.') return root
  const parts = path.split(/[\\/]/)
  if (
    Buffer.byteLength(path) > 4096 ||
    Buffer.from(path).toString() !== path ||
    !parts.every(ordinaryPart)
  )
    throw new ToolError('请使用项目内的普通相对路径。')
  const file = join(root, ...parts)
  if (!allowedFile(root, uri(file)))
    throw new ToolError('目标超出项目范围或包含链接。', 'permission_denied')
  return file
}

function listing(root: string, dir: string) {
  const entries: string[] = []
  const fd = opendirSync(dir)
  try {
    for (let count = 0; count < 2000; count++) {
      const item = fd.readSync()
      if (!item) return entries.sort().join('\n') || '目录中没有可列出的文件。'
      if (
        (item.isFile() || item.isDirectory()) &&
        ordinaryPart(item.name) &&
        allowedFile(root, uri(join(dir, item.name)))
      ) {
        entries.push(item.name + (item.isDirectory() ? '/' : ''))
        if (entries.length >= 500) break
      }
    }
    return entries.sort().join('\n') + '\n（目录过大，列表已截断。）'
  } finally {
    fd.closeSync()
  }
}

// 校验文件身份并限制实际读取量。等待审批时重新取快照，拒绝覆盖期间发生的修改。
function snapshot(file: string) {
  const before = lstatSync(file, { throwIfNoEntry: false })
  if (!before) return
  if (!before.isFile() || before.nlink !== 1 || before.size > limit)
    throw new ToolError('仅支持无链接、1 MiB 以内的普通文本文件。', 'invalid_file')
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const s = fstatSync(fd)
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      s.ino !== before.ino ||
      s.dev !== before.dev ||
      s.size !== before.size
    )
      throw Error()
    const data = Buffer.alloc(s.size)
    let n = 0
    while (n < s.size) {
      const read = readSync(fd, data, n, s.size - n, null)
      if (!read) throw Error()
      n += read
    }
    const text = data.toString('utf8')
    if (text.includes('\0') || !Buffer.from(text).equals(data) || fstatSync(fd).size !== data.length)
      throw new ToolError('文件不是有效的 UTF-8 文本或读取时已改变。', 'invalid_file')
    return { text, ino: s.ino, dev: s.dev, mode: s.mode }
  } finally {
    closeSync(fd)
  }
}

export class WorkTools {
  private opts: Options
  private readonly outputs = new CommandOutputs()
  private closed = false
  private current?: AbortController
  private agent?: LocalExecutor
  private rg: string | null
  constructor(options: Options) {
    this.opts = options
    this.rg = options.rg === undefined ? locateRg(options.binary) : options.rg
  }
  // 正有命令不带沙箱运行。
  get unrestricted() {
    return this.agent?.unrestricted === true
  }
  private full() {
    return this.opts.fullAccess || this.opts.elevated?.() === true
  }
  cancel() {
    this.current?.abort()
  }
  close() {
    this.closed = true
    this.cancel()
    this.outputs.close()
  }

  private async runOp(tool: string, args: unknown): Promise<string> {
    const fail = (error: string, message: string) => JSON.stringify({ error, message })
    if (this.closed) return fail('cancelled', '工具已关闭。')
    if (this.current) return fail('failed', '工具已关闭或有其他操作正在进行。')
    const task = (this.current = new AbortController())
    const { workspace: root, active } = this.opts
    const check = () => {
      let same = false
      try {
        same = usableRoot(root) === root
      } catch {}
      if (task.signal.aborted || !active() || !same) throw new WorkOpError('cancelled', cancelled)
    }
    try {
      return await runWorkOp(tool, args, {
        workspace: root,
        fullAccess: this.full(),
        signal: task.signal,
        check,
        request: this.opts.request,
        rg: this.rg,
        readOutput: (ref) => this.outputs.read(ref),
        shell: (command, cwd, timeoutMs) => this.executeCommand(command, cwd, timeoutMs, task.signal)
      })
    } finally {
      this.current = undefined
    }
  }

  async run(tool: string, args: unknown): Promise<string> {
    if (isWorkOp(tool)) return this.runOp(tool, args)
    if (this.closed || this.current)
      throw new ToolError('工具已关闭或有其他操作正在进行。', this.closed ? 'cancelled' : 'conflict')
    const task = (this.current = new AbortController())
    const { workspace: root, active } = this.opts
    const check = () => {
      if (task.signal.aborted || !active() || usableRoot(root) !== root)
        throw new ToolError(cancelled, 'cancelled')
    }
    try {
      check()
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ToolError('工具参数无效。')
      const keys = Object.keys(args)
      const valid = argumentsFor.get(tool)
      if (!valid || keys.length !== valid.length || keys.some((k) => !valid.includes(k)))
        throw new ToolError('工具名称或参数无效。')
      const { command, path, content } = args as Record<string, unknown>
      if (tool === 'run_command') {
        if (
          typeof command !== 'string' ||
          !command.trim() ||
          Buffer.byteLength(command) > 32768 ||
          Buffer.from(command).toString() !== command ||
          hidden.test(command)
        )
          throw new ToolError('命令为空、过长或包含不可显示字符。')
        return await this.command(command, task.signal)
      }
      if (typeof path !== 'string') throw new ToolError('请提供项目内的相对路径。')
      const ref = tool === 'read_file' && outputPath(path)
      if (ref) {
        const content = this.outputs.read(ref)
        if (content === undefined)
          throw new ToolError('当前会话中没有该命令输出，或输出已过期。', 'file_not_found')
        return content
      }
      const file = target(root, path, tool === 'list_files')
      if (tool === 'list_files') return listing(root, file)
      const old = snapshot(file)
      if (tool === 'read_file') {
        if (!old) throw new ToolError('文件不存在。', 'file_not_found')
        return old.text
      }
      if (
        tool !== 'write_file' ||
        typeof content !== 'string' ||
        Buffer.byteLength(content) > limit ||
        content.includes('\0') ||
        Buffer.from(content).toString() !== content
      )
        throw new ToolError('仅支持写入 1 MiB 以内的 UTF-8 文本。')
      if (old && !(old.mode & 0o200)) throw new ToolError('文件不可写。', 'permission_denied')
      if (old?.text === content) return '内容没有变化。'
      if (!this.full()) {
        if (
          content.length > 3000 ||
          (old?.text.length ?? 0) > 3000 ||
          hidden.test(content + (old?.text ?? ''))
        )
          throw new ToolError('逐次审批仅支持可完整预览的短文本，原文和新文各限 3000 字符。')
        const edit =
          !old && content
            ? prepareEdit(root, { type: 'edit', id: randomUUID(), path, before: '', after: content })
            : undefined
        const preview =
          edit?.preview ??
          (old
            ? '修改 ' + path + '\n\n原文\n' + old.text + '\n\n改为\n' + content
            : '新建空文件 ' + path)
        await new Promise<void>((resolve, reject) => {
          task.signal.addEventListener('abort', () => reject(new ToolError(cancelled, 'cancelled')), {
            once: true
          })
          this.opts.request(
            {
              kind: 'edit',
              id: randomUUID(),
              cwd: root,
              command: preview,
              reason: '仅本次写入，确认后重新核对文件。'
            },
            (ok, expired) =>
              ok === true && !expired
                ? resolve()
                : reject(
                    new ToolError(
                      expired ? '工作机审批超时未确认，文件未写入。' : '工作机拒绝写入。',
                      expired ? 'approval_timeout' : 'rejected'
                    )
                  )
          )
        })
        check()
        if (edit) {
          edit.apply()
          return '已写入文件。'
        }
      }
      check()
      const now = snapshot(target(root, path))
      if (
        old?.ino !== now?.ino ||
        old?.dev !== now?.dev ||
        old?.text !== now?.text ||
        old?.mode !== now?.mode
      )
        throw new ToolError('文件已变化，请重新读取后再修改。', 'conflict')
      if (!old) writeFileSync(file, content, { flag: 'wx', mode: 0o600 })
      else {
        const temp = join(dirname(file), '.device-edit-' + randomUUID())
        writeFileSync(temp, content, { flag: 'wx', mode: old.mode & 0o777 })
        try {
          renameSync(temp, file)
        } catch (e) {
          try {
            unlinkSync(temp)
          } catch {}
          throw e
        }
      }
      return '已写入文件。'
    } catch (error) {
      if (error instanceof ToolError) throw error
      const code = (error as NodeJS.ErrnoException)?.code
      throw new ToolError(
        '工作机操作未完成，请检查路径、文件状态或执行器。',
        code === 'ENOENT'
          ? 'file_not_found'
          : code === 'EACCES' || code === 'EPERM'
            ? 'permission_denied'
            : 'failed'
      )
    } finally {
      this.current = undefined
    }
  }

  private async command(command: string, signal: AbortSignal): Promise<string> {
    try {
      const result = await this.executeCommand(command, this.opts.workspace, 120000, signal)
      return '退出码 ' + result.exitCode + '\n' + result.output
    } catch (error) {
      if (error instanceof WorkOpError) throw new ToolError(error.message, error.detail ?? error.code)
      throw error
    }
  }

  private executeCommand(
    command: string,
    cwdDir: string,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<ShellResult> {
    const { workspace, active, event, request, binary } = this.opts
    const full = this.full()
    if (!binary)
      return Promise.reject(
        new WorkOpError('permission_denied', '请先在工作机的运行环境中准备 Codex 执行器。')
      )
    const cwd = uri(cwdDir)
    const rootUri = uri(workspace)
    if (!allowedFile(workspace, cwd))
      return Promise.reject(new WorkOpError('permission_denied', '执行目录超出项目范围或包含链接。'))
    const id = randomUUID()
    const win = process.platform === 'win32'
    const collector = win && !full ? (this.opts.outputLauncher ?? distribution()) : undefined
    const verify = collector && new VerifiedOutput()
    const script = 'try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n' + command
    const argv = collector
      ? [collector.source, '--orca-capture', script]
      : win
        ? [
            join(
              process.env.SystemRoot || 'C:\\Windows',
              'System32',
              'WindowsPowerShell',
              'v1.0',
              'powershell.exe'
            ),
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            script
          ]
        : ['/bin/sh', '-c', command]
    const sandbox = full
      ? null
      : {
          cwd,
          workspaceRoots: [rootUri],
          windowsSandboxLevel: win ? 'restricted-token' : 'disabled',
          permissions: {
            type: 'managed',
            file_system: {
              type: 'restricted',
              entries: [{ access: 'read', path: { type: 'special', value: { kind: 'root' } } }]
            },
            network: 'restricted'
          }
        }
    const start = Date.now()
    const card = { type: 'command' as const, id, cwd: cwdDir, text: command }
    return new Promise<ShellResult>((resolve, reject) => {
      let done = false,
        started = false,
        closed = false,
        declined = false
      let exitCode: number | undefined
      const capture = this.outputs.capture()
      const live = () => !done && !signal.aborted && active()
      const notify = (e: CommandEvent) => {
        try {
          event(e)
        } catch {
          /* 原生窗口关闭后仍要完成清理。 */
        }
      }
      const finish = (
        error?: string,
        code: 'failed' | 'rejected' | 'cancelled' = 'failed',
        detail?: WorkOpError['detail']
      ) => {
        if (done) return
        done = true
        clearTimeout(timeout)
        clearInterval(watch)
        agent.turn(false)
        if (!closed && error)
          agent.receive({
            id: 3,
            method: 'process/terminate',
            params: { processId: id, graceful: false }
          })
        agent.close()
        this.agent = undefined
        if (!error && verify && !verify.verify())
          error = '工作机未能核对命令输出完整性。命令可能已执行，请先检查结果，避免重复操作。'
        if (error) capture.cancel()
        const output = error || capture.finish()
        const durationMs = Date.now() - start
        const status = declined ? 'declined' : error || exitCode !== 0 ? 'failed' : 'completed'
        if (error) reject(new WorkOpError(code, error, detail))
        else resolve({ exitCode: exitCode as number, output, durationMs })
        notify({
          ...card,
          status,
          ...(exitCode === undefined ? {} : { exitCode }),
          durationMs,
          output
        })
      }
      const agent = new LocalExecutor({
        workspace,
        binary,
        fullAccess: this.opts.fullAccess,
        elevated: this.opts.elevated,
        active: live,
        request: (ask, answer) => {
          let answered = false
          // 工作机独立控制审批有效期，等待用户决定不消耗命令的执行时间。
          clearTimeout(timeout)
          const remaining = deadline - performance.now()
          if (remaining <= 0) return expire()
          request(ask, (ok, expired) => {
            if (done || answered) return
            answered = true
            if (expired)
              return finish('工作机审批超时未确认，命令未执行。', 'failed', 'approval_timeout')
            declined = ok !== true
            if (ok === true && collector && !verifiedLauncher(collector))
              return finish('命令输出启动器校验失败，请重新安装插件。')
            deadline = performance.now() + remaining
            timeout = setTimeout(expire, remaining)
            answer(ok === true && live(), false)
          })
        },
        failed: (why) => finish(why, 'failed', 'executor_error'),
        // 缺少一段输出时不能把剩余部分当作完整结果。
        skipped: () => finish('命令输出无法完整读取。命令可能已执行，请先检查结果。'),
        publish(raw, rejection) {
          if (done) return
          if (!live()) return finish(cancelled, 'cancelled')
          const msg = raw as {
            id?: number
            error?: unknown
            method?: string
            params?: Record<string, unknown>
            result?: Record<string, unknown>
          }
          if (msg.error)
            return finish(
              declined ? '工作机拒绝执行命令。' : (rejection ?? '命令启动失败，请检查执行器和沙箱。'),
              declined ? 'rejected' : 'failed'
            )
          if (msg.id === 1) {
            if (!msg.result?.sessionId) return finish('工作机执行器初始化失败。')
            // 初始化期间获得授权时不再经过审批，启动前仍要核对。
            if (collector && !verifiedLauncher(collector))
              return finish('命令输出启动器校验失败，请重新安装插件。')
            agent.receive({ method: 'initialized', params: {} })
            agent.receive({
              id: 2,
              method: 'process/start',
              params: { processId: id, argv, cwd, env: {}, tty: false, pipeStdin: false, sandbox }
            })
            return
          }
          if (msg.id === 2) {
            if (
              msg.result?.processId !== id ||
              (!agent.unrestricted && msg.result.sandboxType === 'none')
            )
              return finish('命令权限确认失败。')
            started = true
          } else if (msg.params?.processId === id) {
            const p = msg.params
            if (msg.method === 'process/output' && typeof p.chunk === 'string') {
              const part = Buffer.from(p.chunk, 'base64')
              if (!capture.append(verify ? verify.push(part) : part))
                return finish('命令输出超过 16 MiB，请缩小范围。')
            }
            if (msg.method === 'process/exited' && typeof p.exitCode === 'number') exitCode = p.exitCode
            if (msg.method === 'process/closed') closed = true
          }
          if (started && closed && exitCode !== undefined) finish()
        }
      })
      this.agent = agent
      // 没有任何输出的长任务也必须在授权失效时停止。
      const watch = setInterval(() => {
        if (!live()) finish(cancelled, 'cancelled')
      }, 250)
      const expire = () => finish('命令等待超时。', 'failed', 'command_timeout')
      let deadline = performance.now() + timeoutMs
      let timeout = setTimeout(expire, timeoutMs)
      signal.addEventListener('abort', () => finish(cancelled, 'cancelled'), { once: true })
      agent.turn(true)
      agent.receive({ id: 1, method: 'initialize', params: { clientName: 'device-bridge' } })
      notify({ ...card, status: 'inProgress' })
    })
  }
}
