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
  renameSync
} from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runtimeDirectory } from '../core/runtime.ts'

declare const __BRIDGE_LAUNCHER_HASHES__: Record<string, string>
const suffix = process.platform === 'win32' ? '.exe' : ''
export const platformLauncher = process.platform + '-' + process.arch + suffix
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

export type NativeInstall = { directory: string; source: string; digest: string }
export type Installed = { directory: string; command: string }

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

export function protectedWorkspace(directory: string, restore = false) {
  const path = join(directory, 'route.json')
  if (!existsSync(path)) return undefined
  if (restore) {
    unlinkSync(path)
    return undefined
  }
  const info = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof info.workspace !== 'string' || !isAbsolute(info.workspace))
    throw Error('启动器授权信息异常，请恢复本地设置。')
  // Antigravity 启动器无路由本就会拒绝。仅该服务的失效路由不能误挡本机 Codex。
  if (info.agyVersion && !info.both) {
    unlinkSync(path)
    return undefined
  }
  // 上次意外退出遗留的授权不可复用，仅保留拒绝路由所需的目录。
  if (info.token) atomicWrite(path, JSON.stringify({ workspace: info.workspace, expires: 0 }))
  return info.workspace as string
}

export function localRouting(directory: string, binary: string, direct: boolean) {
  atomicWrite(join(directory, 'local.json'), JSON.stringify({ binary, ...(direct && { direct: true }) }))
}

export function installNative(
  binary: string,
  config: NativeInstall = distribution(),
  direct = false
): Installed {
  const { directory, digest, source } = config
  if (!digest || !existsSync(source)) throw Error('发布包没有此平台的原生启动器，请使用对应平台的版本。')
  if (!isAbsolute(binary) || !existsSync(binary)) throw Error('本机 Codex 未就绪。')
  const launch = join(directory, 'orca-bridge' + suffix)
  if (/["$\x00-\x1f\x60*?\[\]]/.test(launch) || basename(binary) === basename(launch))
    throw Error('启动器路径无效。')
  privateFolder(directory)
  const data = readFileSync(source)
  if (hash(data) !== digest) throw Error('启动器校验失败，请重新安装插件。')
  const existing = lstatSync(launch, { throwIfNoEntry: false })
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1))
    throw Error('启动器位置存在链接。')
  if (!existing || hash(readFileSync(launch)) !== digest) atomicWrite(launch, data, 0o700)
  localRouting(directory, binary, direct)
  // 配置带前缀参数的命令，Orca 才会在所选工作区中列举模型。
  return { command: '"' + launch + '" --orca-workspace', directory }
}
