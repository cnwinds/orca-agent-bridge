import { chmod, copyFile, mkdir, mkdtemp, rename, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { constants } from 'node:fs'
import { downloadPackage } from '../core/download.ts'
import { checkPlan, existsDirectory, extract, privateFolder, verifyTree } from '../core/runtime.ts'
import { RELEASES, CODEX_VERSION } from '../core/releases.ts'
import { versions } from './versions.ts'
import type { CliRelease } from './feed.ts'
import pins from './pins.json' with { type: 'json' }

export const platform = process.platform + '-' + process.arch
export const builtins: CliRelease[] = [
  ...Object.entries(RELEASES).map(([platform, r]): CliRelease => ({
    id: 'codex',
    channel: 'stable',
    version: CODEX_VERSION,
    platform,
    pkg: '@openai/codex',
    integrity: r.integrity,
    size: r.size,
    files: [...r.files]
  })),
  ...(pins as CliRelease[])
]
export function packageURL(r: CliRelease) {
  const { id, platform: os, version: v, pkg } = r
  if (
    !/^(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})$/.test(v) ||
    (id === 'pi' ? os !== 'any' : !/^(?:linux|win32|darwin)-(?:arm64|x64)$/.test(os))
  )
    throw Error('CLI 平台或版本无效。')
  const expected = {
    codex: '@openai/codex',
    node: 'node',
    pi: '@earendil-works/pi-coding-agent',
    opencode: 'opencode-' + os.replace('win32-', 'windows-') + (os.endsWith('x64') ? '-baseline' : ''),
    claude: '@anthropic-ai/claude-code-' + os
  }[id]
  if (pkg !== expected || !expected) throw Error('CLI 安装包来源不匹配。')
  if (id === 'node')
    return (
      'https://nodejs.org/dist/v' +
      v +
      '/' +
      (os.startsWith('win32-')
        ? os.replace('win32-', 'win-') + '/node.exe'
        : 'node-v' + v + '-' + os + '.tar.gz')
    )
  return (
    'https://registry.npmjs.org/' +
    pkg +
    '/-/' +
    pkg.split('/').at(-1) +
    '-' +
    v +
    (id === 'codex' ? '-' + os : '') +
    '.tgz'
  )
}
export const entryOf = (r: CliRelease) =>
  r.id === 'pi' ? 'dist/bundle/cli.js' : 'bin/' + r.id + (r.platform.startsWith('win32-') ? '.exe' : '')
export function validateRelease(r: CliRelease) {
  packageURL(r)
  if (
    !Number.isSafeInteger(r.size) ||
    r.size < 1 ||
    r.size > 256 * 1024 * 1024 ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(r.integrity) ||
    !Array.isArray(r.files) ||
    !r.files.length ||
    r.files.length > 256
  )
    throw Error('CLI 安装包清单无效。')
  const names = new Set<string>()
  let end = 0
  for (const file of r.files) {
    const { path, offset, size, sha256 } = file
    if (
      typeof path !== 'string' ||
      names.has(path.toLowerCase()) ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      !Number.isSafeInteger(offset) ||
      offset < end ||
      offset + size > 640 * 1024 * 1024 ||
      !/^[a-f0-9]{64}$/.test(sha256)
    )
      throw Error('CLI 文件清单无效。')
    if (
      r.id === 'pi'
        ? !/^(?:package\.json|dist\/bundle\/(?:chunks\/)?[A-Za-z0-9][A-Za-z0-9_.-]*\.js)$/.test(path)
        : r.id !== 'codex' && path !== entryOf(r)
    )
      throw Error('CLI 清单包含不允许的文件。')
    names.add(path.toLowerCase())
    end = offset + size
  }
  if (r.id === 'codex') checkPlan(r, entryOf(r))
  if (
    !r.files.some((f) => f.path === entryOf(r)) ||
    (r.id === 'pi' &&
      (!names.has('package.json') || !r.files.some((f) => f.path === 'dist/bundle/index.js')))
  )
    throw Error('CLI 缺少入口。')
  if (
    r.id === 'node' &&
    r.platform.startsWith('win32-') &&
    (r.files[0].offset !== 0 || r.files[0].size !== r.size)
  )
    throw Error('Node 文件范围无效。')
}

export function builtin(id: string) {
  return builtins.find(
    (r) =>
      r.id === id && r.version === versions[r.id] && (r.platform === platform || r.platform === 'any')
  )
}
export type InstallOptions = {
  root: string
  signal: AbortSignal
  report: (phase: 'downloading' | 'verifying', received: number, total: number) => void
  probe: (file: string) => Promise<void>
  download?: typeof downloadPackage
  offline?: boolean
}

// 不执行 npm 安装脚本，只解出已核准的文件。损坏副本保留到新副本核验及启动成功。
export async function installRelease(release: CliRelease, options: InstallOptions) {
  const { root, signal, probe, report, download = downloadPackage } = options
  validateRelease(release)
  if (release.platform !== 'any' && release.platform !== platform) throw Error('系统架构与 CLI 不符。')
  const folder = release.id + '-' + release.version + '-' + release.platform
  const target = join(root, folder)
  const entry = entryOf(release)
  const binary = join(target, entry)
  signal.throwIfAborted()
  await privateFolder(root)
  report('verifying', 0, 0)
  const valid = async () => {
    try {
      await verifyTree(target, release, signal)
      await probe(binary)
      return true
    } catch {
      signal.throwIfAborted()
      return false
    }
  }
  if ((await existsDirectory(target)) && (await valid())) return binary
  if (options.offline) throw Error('尚未安装兼容版本或文件已变化。')
  const fs = await statfs(root)
  if (
    fs.bavail * fs.bsize <
    release.size + release.files.reduce((n, f) => n + f.size, 0) + 16 * 1024 * 1024
  )
    throw Error('磁盘可用空间不足。')
  const dir = await mkdtemp(join(root, '.install-'))
  const archive = join(dir, 'package')
  const payload = join(dir, 'payload')
  let damaged = ''
  try {
    report('downloading', 0, release.size)
    await download(packageURL(release), release.integrity, archive, signal, (n) =>
      report('downloading', n, release.size)
    )
    signal.throwIfAborted()
    report('verifying', release.size, release.size)
    if (release.id === 'node' && process.platform === 'win32') {
      await mkdir(join(payload, 'bin'), { recursive: true, mode: 0o700 })
      await copyFile(archive, join(payload, entry))
      await chmod(join(payload, entry), 0o700)
    } else await extract(archive, payload, release, signal)
    await verifyTree(payload, release, signal)
    // Windows 会锁住刚启动过的可执行文件。先在独立版本目录就位，最后探测，成功前不切换入口。
    signal.throwIfAborted()
    if (await existsDirectory(target)) {
      if (await valid()) return binary
      damaged = join(root, '.damaged-' + randomUUID())
      await rename(target, damaged)
    }
    try {
      // Windows 文件扫描器和刚退出的版本探测进程可能短暂占用二进制。
      for (let i = 0; ; i++) {
        try {
          await rename(payload, target)
          break
        } catch (e) {
          if (
            i >= 8 ||
            process.platform !== 'win32' ||
            !['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')
          )
            throw e
          await delay((i + 1) * 100, undefined, { signal })
        }
      }
    } catch (e) {
      // 部分 Windows 文件过滤器持续锁住包含大程序的目录。独占创建副本，全部复核前不能启用。
      if (
        process.platform === 'win32' &&
        ['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '') &&
        release.files.length === 1 &&
        !(await existsDirectory(target))
      ) {
        signal.throwIfAborted()
        await mkdir(target, { mode: 0o700 })
        await mkdir(join(target, 'bin'), { mode: 0o700 })
        await copyFile(join(payload, entry), binary, constants.COPYFILE_EXCL)
      }
      if (!(await existsDirectory(target))) {
        if (damaged) await rename(damaged, target)
        throw e
      }
    }
    await verifyTree(target, release, signal)
    await probe(binary)
    return binary
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
  }
}
