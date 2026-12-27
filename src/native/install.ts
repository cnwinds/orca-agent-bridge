import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative, basename } from 'node:path'
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  unlinkSync,
  mkdirSync,
  renameSync,
  rmSync
} from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runtimeDirectory } from '../core/runtime.ts'
import { pluginVersion } from '../core/version.ts'

declare const __BRIDGE_LAUNCHER_HASHES__: Record<string, string>
const suffix = process.platform === 'win32' ? '.exe' : ''
export const platformLauncher = process.platform + '-' + process.arch + suffix
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

export type NativeInstall = { directory: string; source: string; digest: string }
export type Installed = { directory: string; command: string; launcher: string }
export const routeFile = (directory: string) => join(directory, 'route.json')

export function distribution(): NativeInstall {
  const profile = process.env.ORCA_USER_DATA_PATH || 'default'
  const directory = join(dirname(runtimeDirectory()), 'native', hash(profile).slice(0, 16))
  return {
    directory,
    source: join(dirname(fileURLToPath(import.meta.url)), 'launchers', platformLauncher),
    digest:
      typeof __BRIDGE_LAUNCHER_HASHES__ === 'undefined'
        ? ''
        : __BRIDGE_LAUNCHER_HASHES__[platformLauncher] || ''
  }
}

// 受限命令在用户确认之后才启动。执行前重新核对插件附带的文件，拒绝路径替换。
export function verifiedLauncher({ source, digest }: Pick<NativeInstall, 'source' | 'digest'>) {
  try {
    if (!isAbsolute(source) || /^[\\/]{2}/.test(source) || !digest) return false
    const info = lstatSync(source)
    return (
      info.isFile() &&
      info.nlink === 1 &&
      info.size <= 32 * 1024 * 1024 &&
      relative(realpathSync.native(source), source) === '' &&
      hash(readFileSync(source)) === digest
    )
  } catch {
    return false
  }
}

// 只在用户自己的专用目录内原子替换，拒绝链接。私密数据不通过命令行传递。
function privateFolder(path: string) {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || dirname(path) === path)
    throw Error('启动器需要本机用户目录。')
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const info = lstatSync(path)
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    relative(realpathSync.native(path), path) !== '' ||
    (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
  )
    throw Error('启动器目录不是本机用户私有目录。')
}
export function atomicWrite(path: string, data: Buffer | string, mode = 0o600) {
  privateFolder(dirname(path))
  const tmp = path + '.' + randomUUID()
  try {
    writeFileSync(tmp, data, { mode, flag: 'wx' })
    // Windows 上 Orca 探测或文件扫描会短时占用路由。只重试原子替换，
    // 保留旧路由直至成功，不能先删除目标而意外放行本地命令。
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, path)
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (process.platform !== 'win32' || attempt >= 3 || (code !== 'EPERM' && code !== 'EBUSY'))
          throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt)
        privateFolder(dirname(path))
      }
    }
  } finally {
    try {
      unlinkSync(tmp)
    } catch {}
  }
}

export function installNative(binary: string, config: NativeInstall = distribution()): Installed {
  const { directory, digest, source } = config
  if (!digest || !existsSync(source)) throw Error('发布包没有此平台的原生启动器，请使用对应平台的版本。')
  // Pi RPC 和图片处理由启动器直接提供，可在本机执行器下载期间使用。
  if (binary && (!isAbsolute(binary) || !existsSync(binary))) throw Error('本机 Codex 未就绪。')
  const revision = pluginVersion.replace(/[^A-Za-z0-9._-]/g, '_')
  if (!revision) throw Error('启动器版本无效。')
  const launch = join(directory, 'orca-bridge-' + revision + suffix)
  if (/["$\x00-\x1f\x60*?\[\]]/.test(launch) || basename(binary) === basename(launch))
    throw Error('启动器路径无效。')
  privateFolder(directory)
  const data = readFileSync(source)
  if (hash(data) !== digest) throw Error('启动器校验失败，请重新安装插件。')
  const existing = lstatSync(launch, { throwIfNoEntry: false })
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1))
    throw Error('启动器位置存在链接。')
  if (!existing || hash(readFileSync(launch)) !== digest) atomicWrite(launch, data, 0o700)
  // 旧版本配置过的 Command 会转到本机执行器。上次意外退出遗留的授权不再使用。
  atomicWrite(join(directory, 'local.json'), JSON.stringify({ binary }))
  rmSync(routeFile(directory), { force: true })
  // 配置带前缀参数的命令，Orca 才会在所选工作区中列举模型。
  return { command: '"' + launch + '" --orca-workspace', directory, launcher: launch }
}
