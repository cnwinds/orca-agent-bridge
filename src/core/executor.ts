import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, normalize, resolve, relative, sep } from 'node:path'
import { ordinaryPart } from './edit.ts'
import { fileURLToPath } from 'node:url'
import { toolEnv, within } from './platform.ts'
import { processError } from './runtime-diagnostic.ts'
import type { Approval } from '../protocol.ts'
import type { Code } from './diagnostics.ts'
import { lineReader } from './lines.ts'

export type Ask = Approval
type Payload = Record<string, unknown>
const writeLimit = 4 * 1024 * 1024
// 设备连接的单帧上限是 8 MiB，给外层留出空间。
const replyLimit = 7 * 1024 * 1024
const readOnly = new Set(['fs/getMetadata', 'fs/canonicalize', 'fs/readFile', 'fs/readDirectory'])
const scoped = new Set(['initialized', 'initialize', 'process/read', 'process/terminate'])
const limitError = { code: -32004, message: '当前工作区不可用的路径' }
const outputPrefix = 'try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n'
function localPath(uri: unknown): string {
  if (typeof uri !== 'string' || !uri.startsWith('file:///') || uri.includes('\0'))
    throw Error('无效的本地路径')
  const target = fileURLToPath(uri)
  if (!isAbsolute(target) || /^[\\/]{2}/.test(target) || target.includes('\0'))
    throw Error('无效的本地路径')
  return normalize(target)
}

export function allowedFile(root: string, uri: unknown) {
  try {
    const p = localPath(uri)
    if (!within(root, p) || realpathSync.native(root) !== root) return false
    if (!relative(root, p)) return true
    const parts = relative(root, p).split(sep)
    if (!parts.every(ordinaryPart)) return false
    let current = root
    for (const part of parts) {
      current = join(current, part)
      const stat = lstatSync(current, { throwIfNoEntry: false })
      if (!stat) return true
      if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))
        return false
      const canonical = realpathSync.native(current)
      if (!within(root, canonical) || !ordinaryPart(basename(canonical))) return false
    }
    return true
  } catch {
    return false
  }
}

function powershell(argv: string[]) {
  return (
    /^(pwsh|powershell)(\.exe)?$/.test(basename(argv[0]).toLowerCase()) &&
    argv.length === 3 &&
    argv[1].toLowerCase() === '-command'
  )
}
// Codex 为 PowerShell 附加的输出设置不属于用户要核对的命令。
function shown(argv: string[]) {
  return powershell(argv) && argv[2].startsWith(outputPrefix)
    ? [argv[0], argv[1], argv[2].slice(outputPrefix.length)]
    : argv
}

export function commandText(argv: string[]): string {
  const [binary, ...rest] = shown(argv)
  if (powershell(argv)) return JSON.stringify(binary) + ' -Command ' + JSON.stringify(rest[1])
  return [binary, ...rest].map((v) => JSON.stringify(v)).join(' ')
}

// 按 POSIX 规则还原参数。引号不完整或含续行时不还原。
function words(text: string) {
  const out: string[] = []
  let word: string | undefined
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === quote) quote = ''
    else if (c === '\\' && (quote ? quote === '"' && '\\"$`'.includes(text[i + 1]) : true)) {
      const next = text[++i]
      if (next === undefined || next === '\n') return
      word = (word ?? '') + next
    } else if (quote) word += c
    else if (c === '"' || c === "'") {
      quote = c
      word ??= ''
    } else if (/\s/.test(c)) {
      if (word !== undefined) out.push(word)
      word = undefined
    } else word = (word ?? '') + c
  }
  if (quote) return
  if (word !== undefined) out.push(word)
  return out
}

// Codex 送审的命令与本机的引号写法不同，例如 /bin/bash -lc 'ls'。逐个参数比较，必须完全一致。
function sameCommand(approved: string, argv: string[]) {
  if (approved === commandText(argv)) return true
  const parsed = words(approved)
  const actual = shown(argv)
  return parsed?.length === actual.length && parsed.every((word, i) => word === actual[i])
}

export function validRuntimeRequest(data: unknown): data is Payload {
  return (
    !!data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    typeof (data as Payload).method === 'string'
  )
}

type ExecutorOptions = {
  fullAccess?: boolean
  // 用户在本轮中途授权完全访问时返回真，收回后立即返回假。
  elevated?: () => boolean
  active?: () => boolean
  trace?: (text: string) => void
  binary: string
  workspace: string
  // 只有桥内的拒绝分支可以填写第二个参数。子进程的原文不可用于工具提示。
  publish: (data: unknown, rejection?: string) => void
  request: (a: Ask, answer: (ok: boolean, expired?: boolean) => void) => void
  // 执行器已退出。
  failed: (message: string) => void
  // 跳过了一行无法识别的输出。
  skipped?: (code: Code) => void
}

// 每个会话独立的执行器使用标准输入输出。工作机不开放网络端口。
export class LocalExecutor {
  private child: ChildProcessWithoutNullStreams
  private opts: ExecutorOptions
  private ended = false
  // 已核对、尚未执行的命令。并行的子任务可能同时各有一条。
  private approved: Ask[] = []
  private running = false
  private init = false
  private awaitingConfig = new Set<number | string>()
  private batchMasks = new Map<number | string, boolean[]>()
  private turnId = 0
  // 有命令不带沙箱运行过。收回授权时必须结束这个执行器。
  unrestricted = false
  constructor(opts: ExecutorOptions) {
    if (!opts.binary) throw Error('执行命令需要工作机的 Codex 执行器，请在运行环境中检查修复。')
    this.opts = opts
    const scratch = mkdtempSync(join(tmpdir(), 'device-exec-'))
    const env = { ...toolEnv(), CODEX_HOME: scratch }
    const clear = () => {
      try {
        rmSync(scratch, { force: true, recursive: true, maxRetries: 2 })
      } catch {}
    }
    try {
      this.child = spawn(opts.binary, ['exec-server', '--listen', 'stdio://'], {
        cwd: opts.workspace,
        windowsHide: true,
        env,
        stdio: 'pipe'
      })
    } catch (e) {
      clear()
      throw e
    }
    this.child.stderr.resume()
    this.child.on('error', (error) => this.fail(processError('execStart', error, '本机 Codex').message))
    // 管道中断时执行器会随之退出，由 close 事件收尾。
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr])
      stream.on('error', () => {})
    const exited = (code: number | null, signal: NodeJS.Signals | null) => {
      clear()
      this.fail(processError('execStart', { code, signal }, '本机 Codex').message)
    }
    this.child.on('close', exited)
    // 命令留下的后台进程可能一直占用输出，此时不会触发 close。留一点时间读完已有输出。
    this.child.on('exit', (code, signal) => setTimeout(exited, 1000, code, signal).unref())
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on(
      'data',
      lineReader(
        64 * 1024 * 1024,
        (line) => this.reply(line),
        (code) => opts.skipped?.(code)
      )
    )
  }
  private reply(line: string) {
    if (this.ended) return
    const message = JSON.parse(line)
    const reject = (why: string) =>
      this.opts.publish({ id: message.id, error: { code: -32005, message: why } }, why)
    const mask = this.batchMasks.get(message.id)
    this.batchMasks.delete(message.id)
    if (mask && message.result) {
      const items = message.result.results
      if (!Array.isArray(items) || items.length !== mask.filter(Boolean).length)
        return reject('本机工具的批量结果不完整。')
      let index = 0
      message.result.results = mask.map((allowed) => (allowed ? items[index++] : { Err: limitError }))
    }
    if (this.awaitingConfig.delete(message.id) && message.result) {
      // 不转发工作机的 MCP 地址、环境变量或密钥。
      if (message.result.config) message.result.config = { layers: [], cloudInsertionIndex: 0 }
      if (message.result.requirements)
        message.result.requirements = { layers: [], cloudInsertionIndex: 0 }
    }
    if (message.id !== undefined && Buffer.byteLength(line) > replyLimit)
      return reject('单次工具输出过大，请缩小范围。')
    this.opts.publish(message)
  }
  turn(active: boolean) {
    this.turnId++
    this.running = active
    this.approved = []
  }
  allowOnce(a: Ask) {
    this.approved.push(a)
  }
  private fail(reason: string) {
    if (!this.ended) {
      this.close()
      this.opts.failed(reason)
    }
  }
  // 授权只来自本机已确认的会话，不能由执行请求里的字段触发。
  private full() {
    return (
      (this.opts.fullAccess === true || this.opts.elevated?.() === true) &&
      this.running &&
      this.opts.active?.() === true
    )
  }
  private write(obj: Payload) {
    if (!this.ended) this.child.stdin.write(JSON.stringify(obj) + '\n')
  }
  receive(message: unknown) {
    if (this.ended) return
    if (!validRuntimeRequest(message)) return
    const method = String(message.method)
    const p = (message.params || {}) as Payload
    const id = message.id
    const reject = (why: string, code = -32001) => {
      if (id !== undefined) this.opts.publish({ id, error: { code, message: why } }, why)
    }
    const root = this.opts.workspace
    if (!this.init && method !== 'initialize') return reject('执行器尚未初始化。')
    if (method === 'initialize') {
      if (this.init || p.resumeSessionId) return reject('不支持复用已绑定的执行器。')
      this.init = true
    }
    if (scoped.has(method)) return this.write(message)
    if (method === 'environmentConfig/read') {
      if (!allowedFile(root, p.cwd) || !(typeof id === 'string' || typeof id === 'number'))
        return reject('目录未获授权')
      this.awaitingConfig.add(id)
      return this.write({
        ...message,
        params: { cwd: p.cwd, configPaths: [['mcp_servers']], requirementsPaths: [['mcp_servers']] }
      })
    }
    if (method === 'fs/getMetadataBatch') {
      if (
        !Array.isArray(p.paths) ||
        p.paths.length > 1024 ||
        !(typeof id === 'string' || typeof id === 'number')
      )
        return reject('目录请求无效')
      const mask = p.paths.map((s) => allowedFile(root, s))
      if (mask.every(Boolean)) return this.write(message)
      if (!mask.some(Boolean))
        return this.opts.publish({ id, result: { results: mask.map(() => ({ Err: limitError })) } })
      this.batchMasks.set(id, mask)
      return this.write({ ...message, params: { ...p, paths: p.paths.filter((_, i) => mask[i]) } })
    }
    if (readOnly.has(method)) {
      if (!allowedFile(root, p.path)) return reject(limitError.message, -32004)
      return this.write(message)
    }
    const full = this.full()
    if (full && ['fs/writeFile', 'fs/createDirectory', 'fs/remove'].includes(method)) {
      if (!allowedFile(root, p.path) || !relative(root, localPath(p.path)))
        return reject('补丁目标不在所选项目内。')
      if (p.sandbox != null || p.followSymlinks === true) return reject('不支持该文件权限请求。')
      const common = { path: p.path, followSymlinks: false, sandbox: p.sandbox }
      let params: Payload
      if (method === 'fs/writeFile') {
        if (typeof p.dataBase64 !== 'string' || p.dataBase64.length > writeLimit)
          return reject('文件写入过大。')
        params = { ...common, dataBase64: p.dataBase64 }
      } else if (method === 'fs/createDirectory') {
        params = { ...common, recursive: p.recursive === true }
      } else {
        if (p.recursive || p.force) return reject('不允许直接递归或强制删除。')
        params = { ...common, recursive: false, force: false }
      }
      this.opts.trace?.(method + ' · ' + relative(root, localPath(p.path)))
      return this.write({ id, method, params })
    }
    if (method !== 'process/start' || !this.running || (this.opts.fullAccess && !full))
      return reject('当前会话不允许此工具操作')
    const argv = p.argv
    if (
      !Array.isArray(argv) ||
      argv.length < 1 ||
      argv.some((x) => typeof x !== 'string' || x.includes('\0')) ||
      !allowedFile(root, p.cwd)
    )
      return reject('命令或执行目录无效')
    const cwd = localPath(p.cwd)
    const command = commandText(argv)
    if (command.length > (full ? 128 * 1024 : 6000) || /[\u202a-\u202e\u2066-\u2069]/.test(command))
      return reject('命令过长或包含不可见方向控制字符')
    // 受限模式必须验证沙箱。启动时就是完全访问的会话，只接受 Codex 明确下发的无沙箱命令。
    if (p.managedNetwork || p.enforceManagedNetwork || p.arg0 || p.pipeStdin || p.tty)
      return reject('不支持该命令的额外网络策略或交互方式。')
    if (this.opts.fullAccess && p.sandbox !== null) return reject('Codex 本次命令没有确认完全访问。')
    const sandbox = p.sandbox as Payload | undefined
    const permissions = sandbox?.permissions as Payload | undefined
    const fs = permissions?.file_system as Payload | undefined
    if (
      !full &&
      (!sandbox ||
        permissions?.type !== 'managed' ||
        fs?.type !== 'restricted' ||
        permissions.network !== 'restricted' ||
        !Array.isArray(sandbox.workspaceRoots) ||
        sandbox.workspaceRoots.length !== 1 ||
        !sandbox.workspaceRoots.every((u) => allowedFile(root, u)) ||
        !allowedFile(root, sandbox.cwd))
    )
      return reject('当前版本要求受限网络、受管沙箱和非交互命令')
    if (
      !full &&
      (!Array.isArray(fs?.entries) ||
        !fs.entries.length ||
        fs.entries.some((e) => !e || !['read', 'none'].includes(e.access)))
    )
      return reject('不允许扩大沙箱写入范围')
    if (
      !full &&
      process.platform === 'win32' &&
      sandbox?.windowsSandboxLevel !== 'restricted-token' &&
      sandbox?.windowsSandboxLevel !== 'elevated'
    )
      return reject('未启用 Windows 沙箱')
    const turn = this.turnId
    const execute = () => {
      if (this.running && !this.ended && turn === this.turnId) {
        if (!allowedFile(root, p.cwd)) return reject('工作目录已变化')
        const envPolicy = {
          inherit: 'all',
          ignoreDefaultExcludes: false,
          exclude: [
            'CODEX_PERMISSION_PROFILE',
            'CODEX_VERSION',
            'CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS',
            'CODEX_PLUGIN_METRICS_OUTPUT'
          ],
          set: {},
          includeOnly: []
        }
        // 中途授权时中心仍按受限模式下发，由工作机去掉沙箱。等待确认的这条命令也一样。
        const lift = this.full()
        if (lift) this.unrestricted = true
        this.write({
          ...message,
          params: { ...p, env: {}, envPolicy, ...(lift && { sandbox: null }) }
        })
      }
    }
    // 只有实际命令、目录都与本机已核对的审批相符时，才能复用一次决定。
    const match = this.approved.findIndex((a) => sameCommand(a.command, argv) && resolve(a.cwd) === cwd)
    if (match >= 0) this.approved.splice(match, 1)
    if (full) this.opts.trace?.('执行命令 · ' + command.slice(0, 1600))
    if (full || match >= 0) return execute()
    // 子任务会同时执行命令，由会话依次显示，每条都单独确认。
    this.opts.request(
      { id: randomUUID(), command, cwd, reason: '请核对执行器收到的完整命令。' },
      (ok, expired) => {
        if (this.ended) return
        if (turn !== this.turnId) return reject('本轮审批已失效')
        if (ok === true && expired !== true && this.running) execute()
        else reject(expired === true ? '本机审批超时未确认，命令未执行。' : '本机拒绝执行')
      }
    )
  }
  close() {
    if (this.ended) return
    this.ended = true
    this.child.stdin.end()
    const child = this.child
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill()
    }, 1000)
    timer.unref()
    child.once('close', () => clearTimeout(timer))
  }
}
