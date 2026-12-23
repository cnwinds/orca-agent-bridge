import { execFile } from 'node:child_process'
import { existsSync, realpathSync, statSync, readdirSync } from 'node:fs'
import { join, resolve, delimiter, isAbsolute, parse, relative, sep, basename } from 'node:path'
import { promisify } from 'node:util'
import { homedir, networkInterfaces } from 'node:os'
import { isPrivateAddress } from './transport.ts'

export function addresses(): string[] {
  return Array.from(
    new Set(
      Object.values(networkInterfaces())
        .flatMap((xs) => xs ?? [])
        .filter((x) => x.family === 'IPv4' && isPrivateAddress(x.address))
        .map((x) => x.address)
    )
  ).sort((a, b) => Number(a.startsWith('127.')) - Number(b.startsWith('127.')))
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

function findNative(): string | undefined {
  const win = process.platform === 'win32'
  const folders = (process.env.PATH || '').split(delimiter).filter((x) => isAbsolute(x))
  if (win && process.env.APPDATA) folders.push(join(process.env.APPDATA, 'npm'))
  if (!win) folders.push('/usr/local/bin', '/opt/homebrew/bin', join(homedir(), '.local/bin'))
  for (const dir of folders) {
    const path = join(dir, win ? 'codex.exe' : 'codex')
    if (existsSync(path) && statSync(path).isFile()) return path
    if (win) {
      // npm 包的 .cmd 需要 shell。直接启动平台包中的原生程序。
      const base = join(dir, 'node_modules', '@openai')
      for (const root of [join(base, 'codex', 'node_modules', '@openai'), base]) {
        const vendor = join(root, 'codex-win32-' + process.arch, 'vendor')
        if (!existsSync(vendor)) continue
        for (const target of readdirSync(vendor)) {
          for (const sub of ['bin', 'codex']) {
            const file = join(vendor, target, sub, 'codex.exe')
            if (existsSync(file)) return file
          }
        }
      }
    }
  }
}
export async function probeCodex(): Promise<{ binary: string; version: string }> {
  const binary = findNative()
  if (!binary || !basename(binary).startsWith('codex'))
    throw Error('未找到 Codex CLI。请安装后重启 Orca。')
  const run = promisify(execFile)
  const opts = { env: cleanEnv(), timeout: 5000, windowsHide: true, encoding: 'utf-8' as const }
  try {
    const [info, help] = await Promise.all([
      run(binary, ['--version'], opts),
      run(binary, ['exec-server', '--help'], opts)
    ])
    if (!help.stdout.includes('--listen')) throw Error()
    return { binary: resolve(binary), version: info.stdout.trim().slice(0, 70) }
  } catch {
    throw Error('需要支持 exec-server 的 Codex CLI，已测试版本 0.177.4。')
  }
}
