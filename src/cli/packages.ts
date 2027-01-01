import { chmod, copyFile, mkdir, mkdtemp, rename, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { downloadPackage } from '../core/download.ts'
import {
  checkPlan,
  existsDirectory,
  extract,
  privateFolder,
  validCache,
  verifyTree
} from '../core/runtime.ts'
import { retryBusy, RuntimeError, systemCode, withCode } from '../core/runtime-io.ts'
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
function validation(message: string, runtimeReason: string) {
  return new RuntimeError(message, { runtimeStep: 'package_validate', runtimeReason })
}
function packageError(message: string, error: unknown, runtimeStep: string, runtimeReason: string) {
  const code = systemCode(error)
  return new RuntimeError(withCode(message, error), {
    runtimeStep,
    runtimeReason,
    ...(code ? { systemCode: code } : {})
  })
}
export function packageURL(r: CliRelease) {
  const { id, platform: os, version: v, pkg } = r
  if (
    !/^(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})$/.test(v) ||
    (id === 'pi' ? os !== 'any' : !/^(?:linux|win32|darwin)-(?:arm64|x64)$/.test(os))
  )
    throw validation('CLI 平台或版本无效。', 'platform')
  const expected = {
    codex: '@openai/codex',
    node: 'node',
    pi: '@earendil-works/pi-coding-agent',
    opencode: 'opencode-' + os.replace('win32-', 'windows-') + (os.endsWith('x64') ? '-baseline' : ''),
    claude: '@anthropic-ai/claude-code-' + os
  }[id]
  if (pkg !== expected || !expected) throw validation('CLI 安装包来源不匹配。', 'source')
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
    throw validation('CLI 安装包清单无效。', 'manifest')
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
      throw validation('CLI 文件清单无效。', 'manifest')
    if (
      r.id === 'pi'
        ? !/^(?:package\.json|dist\/bundle\/(?:chunks\/)?[A-Za-z0-9][A-Za-z0-9_.-]*\.js)$/.test(path)
        : r.id !== 'codex' && path !== entryOf(r)
    )
      throw validation('CLI 清单包含不允许的文件。', 'manifest')
    names.add(path.toLowerCase())
    end = offset + size
  }
  if (r.id === 'codex') checkPlan(r, entryOf(r))
  if (
    !r.files.some((f) => f.path === entryOf(r)) ||
    (r.id === 'pi' &&
      (!names.has('package.json') || !r.files.some((f) => f.path === 'dist/bundle/index.js')))
  )
    throw validation('CLI 缺少入口。', 'manifest')
  if (
    r.id === 'node' &&
    r.platform.startsWith('win32-') &&
    (r.files[0].offset !== 0 || r.files[0].size !== r.size)
  )
    throw validation('Node 文件范围无效。', 'manifest')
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
  if (release.platform !== 'any' && release.platform !== platform)
    throw validation('系统架构与 CLI 不符。', 'platform')
  const folder = release.id + '-' + release.version + '-' + release.platform
  const target = join(root, folder)
  const entry = entryOf(release)
  const binary = join(target, entry)
  signal.throwIfAborted()
  let stage = 'package_prepare'
  let reason = 'disk'
  let message = '无法创建 CLI 安装目录，请检查磁盘空间和权限。'
  let dir = ''
  let failed = false
  try {
    await retryBusy(() => privateFolder(root), signal)
    report('verifying', 0, 0)
    const hasTarget = async () => {
      stage = 'package_check'
      reason = 'disk'
      message = '检查 CLI 安装目录失败，请检查文件占用和权限。'
      return existsDirectory(target)
    }
    const valid = async () => {
      stage = 'package_verify'
      reason = 'integrity'
      message = '校验已安装的 CLI 文件失败，请检查文件完整性和占用。'
      if (!(await validCache(target, release, signal))) return false
      // 文件已经逐项核对。探测失败时保留原件，不用同一安装包覆盖。
      stage = 'package_probe'
      reason = 'probe'
      message = 'CLI 启动自检失败。'
      await probe(binary)
      return true
    }
    if ((await hasTarget()) && (await valid())) return binary
    if (options.offline)
      throw new RuntimeError('尚未安装兼容版本或文件已变化。', {
        runtimeStep: 'package_check',
        runtimeReason: 'offline'
      })
    stage = 'package_space'
    reason = 'disk'
    message = '无法检查安装目录的磁盘空间。'
    const fs = await statfs(root)
    if (
      fs.bavail * fs.bsize <
      release.size + release.files.reduce((n, f) => n + f.size, 0) + 16 * 1024 * 1024
    )
      throw new RuntimeError('磁盘可用空间不足。', {
        runtimeStep: 'package_space',
        runtimeReason: 'noSpace'
      })
    stage = 'package_prepare'
    reason = 'disk'
    message = '无法创建安装临时目录，请检查磁盘空间和权限。'
    dir = await mkdtemp(join(root, '.install-'))
    const archive = join(dir, 'package')
    const payload = join(dir, 'payload')
    let damaged = ''
    report('downloading', 0, release.size)
    stage = 'package_download'
    reason = 'download'
    message = '下载 CLI 安装包失败，请检查网络和磁盘空间。'
    await download(packageURL(release), release.integrity, archive, signal, (n) =>
      report('downloading', n, release.size)
    )
    signal.throwIfAborted()
    report('verifying', release.size, release.size)
    stage = 'package_extract'
    reason = 'extract'
    message = '解压 CLI 安装包失败，请检查磁盘空间和权限。'
    if (release.id === 'node' && process.platform === 'win32') {
      await mkdir(join(payload, 'bin'), { recursive: true, mode: 0o700 })
      await copyFile(archive, join(payload, entry))
      await chmod(join(payload, entry), 0o700)
    } else await extract(archive, payload, release, signal)
    stage = 'package_verify'
    reason = 'integrity'
    message = '校验 CLI 安装文件失败，请检查文件完整性。'
    await verifyTree(payload, release, signal)
    // Windows 会锁住刚启动过的可执行文件。先在独立版本目录就位，最后探测，成功前不切换入口。
    signal.throwIfAborted()
    if (await hasTarget()) {
      if (await valid()) return binary
      stage = 'package_install'
      reason = 'backup'
      message = '备份原 CLI 目录失败，请检查文件占用和权限。'
      damaged = join(root, '.damaged-' + randomUUID())
      await retryBusy(() => rename(target, damaged), signal)
    }
    stage = 'package_install'
    reason = 'disk'
    message = '安装 CLI 文件失败，请检查文件占用和权限。'
    try {
      await retryBusy(() => rename(payload, target), signal)
    } catch (e) {
      // 部分 Windows 文件过滤器持续锁住包含大程序的目录。独占创建副本，全部复核前不能启用。
      if (
        process.platform === 'win32' &&
        ['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '') &&
        release.files.length === 1 &&
        !(await hasTarget())
      ) {
        signal.throwIfAborted()
        stage = 'package_install'
        reason = 'disk'
        message = '安装 CLI 文件失败，请检查文件占用和权限。'
        await mkdir(target, { mode: 0o700 })
        await mkdir(join(target, 'bin'), { mode: 0o700 })
        await copyFile(join(payload, entry), binary, constants.COPYFILE_EXCL)
      }
      if (!(await hasTarget())) {
        if (damaged) {
          stage = 'package_install'
          reason = 'restore'
          message = '恢复原 CLI 目录失败，请检查文件占用和权限。'
          await retryBusy(() => rename(damaged, target))
        }
        stage = 'package_install'
        reason = 'disk'
        message = '安装 CLI 文件失败，请检查文件占用和权限。'
        throw e
      }
    }
    stage = 'package_verify'
    reason = 'integrity'
    message = '复核 CLI 安装文件失败，请检查文件完整性。'
    await verifyTree(target, release, signal)
    stage = 'package_probe'
    reason = 'probe'
    message = 'CLI 启动自检失败。'
    await probe(binary)
    return binary
  } catch (error) {
    failed = true
    signal.throwIfAborted()
    if (error instanceof RuntimeError) {
      if (error.details.runtimeStep) throw error
      throw new RuntimeError(error.message, {
        runtimeStep: stage,
        runtimeReason: reason,
        ...error.details
      })
    }
    throw packageError(message, error, stage, reason)
  } finally {
    if (dir)
      await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }).catch((error) => {
        if (!failed) throw packageError('清理安装临时目录失败。', error, 'package_cleanup', 'cleanup')
      })
  }
}
