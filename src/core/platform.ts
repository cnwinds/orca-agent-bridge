import childProcess from 'node:child_process'
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { join, resolve, delimiter, isAbsolute, parse, relative, sep, basename, dirname } from 'node:path'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { CODEX_VERSION } from './releases.ts'
import { fileBusy, RuntimeError, systemCode } from './runtime-io.ts'
import { probeError, processError, type ProbeStep } from './runtime-diagnostic.ts'
import { isPrivateAddress } from './transport.ts'

export function privateInterfaces(network = networkInterfaces()) {
  const seen = new Set<string>()
  const rows: { name: string; address: string }[] = []
  for (const [name, items] of Object.entries(network)) {
    for (const { family, address } of items ?? []) {
      if (family !== 'IPv4' || !isPrivateAddress(address) || seen.has(address)) continue
      seen.add(address)
      const label = name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim()
      rows.push({ name: label.slice(0, 80), address })
    }
  }
  // 保留系统顺序。回环只供本机使用，默认邀请优先选其他网卡。
  return rows.sort((a, b) => Number(a.address === '127.0.0.1') - Number(b.address === '127.0.0.1'))
}
export function addresses(): string[] {
  return privateInterfaces().map((row) => row.address)
}

// “全部”是本机私网地址的集合，不把通配地址交给操作系统或配对协议。
export function listenAddresses(selection: string, available = addresses()) {
  if (selection === 'all' && available.length) return available
  if (available.includes(selection)) return [selection]
  throw Error('请确认本机私网地址和端口。')
}
export function usableRoot(dir: string): string {
  if (!dir || !isAbsolute(dir) || /^[\\/]{2}|[\x00-\x1f]/.test(dir))
    throw Error('请选择本机的项目目录。')
  const root = realpathSync.native(dir)
  if (
    root === parse(root).root ||
    root === homedir() ||
    /^[\\/]{2}/.test(root) ||
    !statSync(root).isDirectory()
  )
    throw Error('请使用具体的项目文件夹，不能使用磁盘根目录、网络目录或整个主目录。')
  return root
}
export function within(root: string, path: string): boolean {
  const r = relative(root, path)
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep)
}
export function cleanEnv(input: NodeJS.ProcessEnv = process.env, executor = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(input)) {
    if (!v) continue
    if (
      /^(systemroot|username|user|logname|userdomain|localappdata|appdata|allusersprofile|programdata|programfiles(\(x86\))?|programw6432|commonprogramfiles|psmodulepath|home|userprofile|homedrive|homepath|windir|systemdrive|os|processor_architecture|tmp|temp|tmpdir|comspec|pathext|shell|lang|lc_\w+|xdg_runtime_dir|xdg_config_home|dbus_session_bus_address|ssl_cert_file|ssl_cert_dir|node_extra_ca_certs)$/i.test(
        k
      )
    )
      env[k] = v
  }
  // 子进程避开商店版 pwsh。受限令牌不能启动该别名。
  env.PATH = (input.PATH || input.Path || '')
    .split(delimiter)
    .filter(
      (x) =>
        x &&
        isAbsolute(x) &&
        (!executor || process.platform !== 'win32' || !/\\Microsoft\\WindowsApps(?:\\|$)/i.test(x))
    )
    .join(delimiter)
  return env
}

// 项目命令使用的环境。任务可能要求用 orca 命令上报结果，需要找到同一个 Orca 实例。
export function toolEnv(input: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = cleanEnv(input, true)
  const profile = input.ORCA_USER_DATA_PATH
  if (!profile) return env
  env.ORCA_USER_DATA_PATH = profile
  const { resourcesPath } = process as NodeJS.Process & { resourcesPath?: string }
  const bin = join(
    input.ORCA_APP_RESOURCES_PATH ||
      resourcesPath ||
      join(dirname(process.execPath), process.platform === 'darwin' ? '../Resources' : 'resources'),
    'bin'
  )
  const dirs = (env.PATH ?? '').split(delimiter)
  // 放在末尾，不改变项目原有命令的优先级。
  if (isAbsolute(bin) && existsSync(bin) && !dirs.some((dir) => resolve(dir) === resolve(bin)))
    env.PATH = [...dirs.filter(Boolean), bin].join(delimiter)
  return env
}

export type NativeRuntime = { binary: string; version: string }
const win = process.platform === 'win32'
const executable = win ? 'codex.exe' : 'codex'
export const codeModeHost = (windows: boolean) => 'codex-code-mode-host' + (windows ? '.exe' : '')
const system = win
  ? 'pc-windows-msvc'
  : process.platform === 'darwin'
    ? 'apple-darwin'
    : 'unknown-linux-musl'
const target = (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-' + system
const incompatible = '需要支持 exec-server 和 app-server 的 Codex CLI ' + CODEX_VERSION + '。'

function absoluteLocal(path: string) {
  return isAbsolute(path) && !/^[\\/]{2}|[\x00-\x1f]/.test(path) && (!win || /^[a-z]:[\\/]/i.test(path))
}

// 拒绝脚本、管道和命令包装器。格式检查不能代替安装包来源验证。
async function checkFormat(path: string) {
  const stat = statSync(path)
  if (!stat.isFile() || (!win && !(stat.mode & 0o111))) throw Error()
  const file = await open(path, 'r')
  try {
    const b = Buffer.alloc(64)
    if ((await file.read(b, 0, 64, 0)).bytesRead !== 64) throw Error()
    if (win) {
      const offset = b.readUInt32LE(60)
      if (
        b.readUInt16LE(0) !== 0x5a4d ||
        offset < 64 ||
        offset > stat.size - 4 ||
        (await file.read(b, 0, 4, offset)).bytesRead !== 4 ||
        b.readUInt32LE(0) !== 0x4550
      )
        throw Error()
    } else if (process.platform === 'linux') {
      if (b.readUInt32BE(0) !== 0x7f454c46 || b[4] !== 2) throw Error()
    } else if (
      process.platform !== 'darwin' ||
      ![0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xcafebabf].includes(b.readUInt32BE(0))
    ) {
      throw Error()
    }
  } finally {
    await file.close()
  }
}

// 托管包首次启动可能触发实时扫描。每轮检查共享时限，最多再试一轮。
export async function probeBinary(
  binary: string,
  signal?: AbortSignal,
  expected: string = CODEX_VERSION,
  onRetry?: () => void
): Promise<NativeRuntime> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await probeOnce(binary, signal, expected, 30_000)
    } catch (error) {
      signal?.throwIfAborted()
      if (attempt || !(error instanceof TransientProbeError)) throw error
      onRetry?.()
      await delay(500, undefined, { signal })
    }
  }
}

class TransientProbeError extends RuntimeError {}

async function probeOnce(
  binary: string,
  signal: AbortSignal | undefined,
  expected: string,
  limit: number
): Promise<NativeRuntime> {
  const version = 'codex-cli ' + expected
  signal?.throwIfAborted()
  const timeout = AbortSignal.timeout(limit)
  const watch = signal ? AbortSignal.any([signal, timeout]) : timeout
  let cwd: string | undefined
  let stage: ProbeStep = 'binary'
  try {
    if (
      !absoluteLocal(binary) ||
      !['linux', 'darwin', 'win32'].includes(process.platform) ||
      !['x64', 'arm64'].includes(process.arch)
    )
      throw Error()
    const path = realpathSync.native(binary)
    const name = win ? basename(path).toLowerCase() : basename(path)
    if (
      !absoluteLocal(path) ||
      (name !== executable && name !== 'codex-' + target + (win ? '.exe' : ''))
    )
      throw Error()
    await checkFormat(path)
    // 版本与帮助命令即使缺少同目录的执行组件也能成功。
    stage = 'host'
    const host = join(dirname(path), codeModeHost(win))
    if (!lstatSync(host).isFile()) throw Error()
    await checkFormat(host)
    watch.throwIfAborted()
    stage = 'temp'
    cwd = await mkdtemp(join(realpathSync.native(tmpdir()), 'device-probe-'))
    // 工作机不要求登录。探测进程不继承真实主目录、密钥、代理或工作区配置。
    const env: NodeJS.ProcessEnv = {
      HOME: cwd,
      USERPROFILE: cwd,
      CODEX_HOME: cwd,
      XDG_CONFIG_HOME: cwd,
      APPDATA: cwd,
      LOCALAPPDATA: cwd,
      TEMP: cwd,
      TMP: cwd,
      TMPDIR: cwd,
      PATH: '',
      ...(win ? { SystemRoot: process.env.SystemRoot, windir: process.env.windir } : {})
    }
    const run = (args: string[]) =>
      new Promise<string>((accept, reject) => {
        watch.throwIfAborted()
        childProcess.execFile(
          path,
          args,
          {
            env,
            cwd,
            windowsHide: true,
            shell: false,
            encoding: 'utf8',
            maxBuffer: 128 * 1024,
            signal: watch,
            killSignal: 'SIGKILL',
            timeout: limit
          },
          (err, out) => (err ? reject(err) : accept(out.trim()))
        )
      })
    stage = 'version'
    const reported = await run(['--version'])
    if (reported !== version) {
      const actual = /^codex-cli (\d{1,8}\.\d{1,8}\.\d{1,8})$/.exec(reported)?.[1]
      if (actual) throw probeError(stage, 'mismatch', { cli: actual, target: expected })
      throw probeError(stage, reported ? 'invalid' : 'empty')
    }
    stage = 'executor'
    const executor = await run(['exec-server', '--help'])
    if (!/\bcodex exec-server\b/.test(executor) || !/(?:^|\s)--listen(?:\s|=|$)/.test(executor))
      throw probeError(stage, executor ? 'invalid' : 'empty')
    stage = 'server'
    const server = await run(['app-server', '--help'])
    if (!/\bcodex app-server\b/.test(server)) throw probeError(stage, server ? 'invalid' : 'empty')
    watch.throwIfAborted()
    return { binary: path, version }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof RuntimeError) throw error
    const code = systemCode(error)
    const child = error as { killed?: boolean; signal?: string } | undefined
    const timedOut =
      timeout.aborted || code === 'ETIMEDOUT' || (child?.killed && child.signal === 'SIGKILL')
    if (timedOut || fileBusy(error)) {
      const failure = probeError(stage, timedOut ? 'timeout' : 'busy', {
        systemCode: timeout.aborted ? 'PROBE_TIMEOUT' : code || 'ETIMEDOUT'
      })
      throw new TransientProbeError(failure.message, failure.details)
    }
    if ((stage === 'binary' || stage === 'host') && !code) throw probeError(stage, 'invalid')
    throw processError(stage, error)
  } finally {
    if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

function* npmCandidates(scope: string) {
  const base = join(scope, 'codex')
  const name = 'codex-' + process.platform + '-' + process.arch
  for (const pkg of [join(base, 'node_modules', '@openai', name), join(scope, name), base]) {
    yield join(pkg, 'vendor', target, 'bin', executable)
  }
}

function* candidates() {
  const dirs = (process.env.PATH || process.env.Path || '').split(delimiter)
  const home = homedir()
  if (win) {
    if (process.env.APPDATA) dirs.push(join(process.env.APPDATA, 'npm'))
  } else {
    dirs.push('/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', join(home, '.npm-global', 'bin'))
  }
  dirs.push(join(home, '.local', 'bin'), join(home, '.cargo', 'bin'), join(home, '.codex', 'bin'))
  for (const raw of new Set(dirs)) {
    const dir = win ? raw.replace(/^"(.+)"$/, '$1') : raw
    if (!absoluteLocal(dir) || /(?:^|[\\/])node_modules[\\/]\.bin[\\/]?$/i.test(dir)) continue
    const file = join(dir, executable)
    yield file
    // npm 在 Unix 上通常把 bin/codex 链接到 @openai/codex/bin/codex.js。
    // 仅从链接目标推导平台包路径，不解释也不执行包装脚本。
    if (win) yield* npmCandidates(join(dir, 'node_modules', '@openai'))
    else {
      try {
        const shim = realpathSync.native(file)
        if (shim.endsWith('/@openai/codex/bin/codex.js')) {
          yield* npmCandidates(dirname(dirname(dirname(shim))))
        }
      } catch {
        /* PATH 可含失效链接。 */
      }
      if (basename(dir) === 'bin')
        yield* npmCandidates(join(dir, '..', 'lib', 'node_modules', '@openai'))
    }
  }
}

export async function probeCodex(signal?: AbortSignal): Promise<NativeRuntime> {
  signal?.throwIfAborted()
  const cwd = realpathSync.native(process.cwd())
  const project = cwd !== parse(cwd).root && cwd !== resolve(homedir())
  const excluded = (file: string) => dirname(file) === cwd || (project && within(cwd, file))
  const seen = new Set<string>()
  for (const raw of candidates()) {
    signal?.throwIfAborted()
    try {
      if (excluded(resolve(raw)) || !existsSync(raw)) continue
      const actual = realpathSync.native(raw)
      if (excluded(actual) || seen.has(actual)) continue
      seen.add(actual)
      // PATH 中可能有多个无关或过期的程序，仍快速筛选，失败后继续找下一个。
      return await probeOnce(actual, signal, CODEX_VERSION, 5000)
    } catch {
      signal?.throwIfAborted()
      // PATH 中存在旧版本时继续寻找兼容安装。
    }
  }
  throw Error('找不到兼容的本机安装。' + incompatible)
}
