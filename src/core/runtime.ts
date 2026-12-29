import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  lstat,
  realpath,
  mkdir,
  mkdtemp,
  readdir,
  open,
  rename,
  rm,
  statfs,
  type FileHandle
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, isAbsolute, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { codeModeHost, probeCodex, probeBinary, type NativeRuntime } from './platform.ts'
import { CODEX_VERSION, RELEASES } from './releases.ts'
import { downloadVerified } from './download.ts'
import type { RuntimeStatus } from '../protocol.ts'

export type PreparedRuntime = NativeRuntime & { source: 'managed' | 'system' }
export type PrepareRuntime = (
  signal: AbortSignal,
  report: (s: RuntimeStatus) => void
) => Promise<PreparedRuntime>
type PinnedFile = { path: string; offset: number; size: number; sha256: string }
export type Release = { integrity: string; size: number; files: readonly PinnedFile[] }
type Dependencies = {
  lookup: typeof probeCodex
  probe: typeof probeBinary
  download: typeof downloadVerified
  directory: () => string
  packages: Readonly<Record<string, Release>>
}
const platform = process.platform + '-' + process.arch
const binaryPath = process.platform === 'win32' ? 'bin/codex.exe' : 'bin/codex'
const folder = CODEX_VERSION + '-' + platform
const maxUnpacked = 640 * 1024 * 1024
const corrupt = '专用执行器文件不完整或已变化。'
const unsafe = '专用执行器目录不安全，请检查是否存在链接或权限异常。'
const noSpace = '磁盘可用空间不足，请清理空间后重试。'
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT'
const managedError = (e: unknown, defaultMessage: string) => {
  if ((e as NodeJS.ErrnoException)?.code === 'ENOSPC') return Error(noSpace)
  if (e instanceof Error && !('code' in e) && /[\u4e00-\u9fff]/.test(e.message)) return e
  return Error(defaultMessage)
}

export function runtimeDirectory() {
  const home = homedir()
  if (process.platform === 'win32')
    return join(
      process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'),
      'OrcaDeviceBridge',
      'runtime'
    )
  if (process.platform === 'darwin')
    return join(home, 'Library', 'Application Support', 'OrcaDeviceBridge', 'runtime')
  return join(home, '.local', 'share', 'orca-device-bridge', 'runtime')
}

export async function privateFolder(dir: string) {
  if (!isAbsolute(dir) || /^[\\/]{2}/.test(dir) || resolve(dir) !== dir || dir === dirname(dir))
    throw Error(unsafe)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const stat = await lstat(dir)
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    relative(dir, await realpath(dir)) !== '' ||
    (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0))
  )
    throw Error(unsafe)
}

export function checkPlan(r: Release, entry = binaryPath) {
  const windows = entry.endsWith('.exe')
  const host = 'bin/' + codeModeHost(windows)
  const allowed = new Set([
    'codex-package.json',
    host,
    ...(windows
      ? [
          'bin/codex.exe',
          'codex-path/rg.exe',
          'codex-resources/codex-command-runner.exe',
          'codex-resources/codex-windows-sandbox-setup.exe'
        ]
      : ['bin/codex', 'codex-path/rg', 'codex-resources/bwrap'])
  ])
  let end = 0
  const files = new Set<string>()
  for (const f of r.files) {
    if (
      !allowed.has(f.path) ||
      !Number.isSafeInteger(f.offset) ||
      !Number.isSafeInteger(f.size) ||
      f.offset < end ||
      f.size <= 0 ||
      f.offset + f.size > maxUnpacked ||
      !/^[a-f0-9]{64}$/.test(f.sha256) ||
      files.has(f.path)
    )
      throw Error('插件内的版本清单无效。')
    end = f.offset + f.size
    files.add(f.path)
  }
  if (!files.has(entry) || !files.has('codex-package.json')) throw Error('插件的版本清单缺少执行器。')
  if (!files.has(host)) throw Error('插件的版本清单缺少 ' + host + '。')
}

// 只按已固定的解压偏移、长度和文件名写入。安装包的路径、链接、权限和脚本均不参与决策。
export async function extract(archive: string, target: string, release: Release, signal: AbortSignal) {
  const files = release.files
  const bytes = (await lstat(archive)).size
  if (bytes !== release.size) throw Error('安装包大小与发布清单不一致。')
  let file: FileHandle | undefined
  let index = 0
  let position = 0
  try {
    await pipeline(
      createReadStream(archive),
      createGunzip({ chunkSize: 256 * 1024 }),
      async (stream: AsyncIterable<Buffer>) => {
        for await (const chunk of stream) {
          signal.throwIfAborted()
          const end = position + chunk.length
          if (end > maxUnpacked) throw Error('解压数据超过限制。')
          while (index < files.length) {
            const record = files[index]
            if (record.offset >= end) break
            if (!file) {
              const name = join(target, record.path)
              await mkdir(dirname(name), { recursive: true, mode: 0o700 })
              file = await open(name, 'wx', record.path.endsWith('.json') ? 0o600 : 0o700)
            }
            const limit = record.offset + record.size
            const segment = chunk.subarray(
              Math.max(0, record.offset - position),
              Math.min(chunk.length, limit - position)
            )
            await file.writeFile(segment)
            if (end < limit) break
            await file.close()
            file = undefined
            index++
          }
          position = end
        }
      },
      { signal }
    )
    if (index !== files.length) throw Error(corrupt)
  } finally {
    await file?.close()
  }
}

// 复用前按发布时写进插件的摘要逐个检查所有文件，排除附加 DLL、目录链接和硬链接。
export async function verifyTree(target: string, release: Release, signal: AbortSignal) {
  const paths = new Set(release.files.map((f) => f.path))
  const dirs = new Set([''])
  for (const { path } of release.files) {
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
  }
  for (const part of dirs) {
    signal.throwIfAborted()
    const dir = join(target, part)
    const info = await lstat(dir)
    if (
      info.isSymbolicLink() ||
      !info.isDirectory() ||
      (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0))
    )
      throw Error(unsafe)
    for (const name of await readdir(dir)) {
      const sub = part ? part + '/' + name : name
      if (!paths.has(sub) && !dirs.has(sub)) throw Error(corrupt)
    }
  }
  for (const f of release.files) {
    const file = join(target, f.path)
    const st = await lstat(file)
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.size !== f.size ||
      (process.platform !== 'win32' &&
        ((st.mode & 0o6022) !== 0 || (!f.path.endsWith('.json') && !(st.mode & 0o100))))
    )
      throw Error(corrupt)
    const hash = createHash('sha256')
    for await (const data of createReadStream(file, { signal, highWaterMark: 1024 * 1024 }))
      hash.update(data)
    if (hash.digest('hex') !== f.sha256) throw Error(corrupt)
  }
}

export async function existsDirectory(path: string) {
  try {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error(unsafe)
    return true
  } catch (e) {
    if (missing(e)) return false
    throw e
  }
}

// 依赖仅由本模块和测试构造。面板、配对信息和网络均不能指定下载地址、文件名、命令或版本。
export function makePreparer(deps: Dependencies): PrepareRuntime {
  return async (signal, report) => {
    const update = (status: RuntimeStatus['status'], message: string, received = 0, total = 0) => {
      signal.throwIfAborted()
      report({ status, message, received, total, source: status === 'checking' ? '' : 'managed' })
    }
    update('checking', '正在检查本机 Codex。')
    try {
      const installed = await deps.lookup(signal)
      signal.throwIfAborted()
      return { ...installed, source: 'system' }
    } catch {
      signal.throwIfAborted()
    }
    const release = deps.packages[platform]
    if (!release) throw Error('暂不支持此操作系统或处理器架构。')
    checkPlan(release)
    const root = deps.directory()
    const target = join(root, folder)
    const url = 'https://registry.npmjs.org/@openai/codex/-/codex-' + folder + '.tgz'
    const managed = async (): Promise<PreparedRuntime> => ({
      ...(await deps.probe(join(target, binaryPath), signal)),
      source: 'managed'
    })
    try {
      await privateFolder(root)
      if (await existsDirectory(target)) {
        update('verifying', '正在校验 Codex CLI')
        let valid = false
        try {
          await verifyTree(target, release, signal)
          valid = true
        } catch (e) {
          signal.throwIfAborted()
          if ((e as Error).message === unsafe) throw e
        }
        if (valid) return await managed()
      }
      const disk = await statfs(root)
      const need =
        release.size + release.files.reduce((total, file) => total + file.size, 0) + 16 * 1024 * 1024
      if (disk.bavail * disk.bsize < need) throw Error(noSpace)
      signal.throwIfAborted()
      const staging = await mkdtemp(join(root, '.prepare-'))
      const archive = join(staging, 'package.tgz')
      const extracted = join(staging, 'payload')
      try {
        let last = 0
        const message = '正在下载 Codex CLI'
        update('downloading', message, 0, release.size)
        await deps.download(url, release.integrity, archive, signal, (received) => {
          if (Date.now() - last >= 160 || received === release.size) {
            last = Date.now()
            update('downloading', message, received, release.size)
          }
        })
        update('verifying', '正在解压并核验专用执行器和配套工具。')
        await extract(archive, extracted, release, signal)
        await verifyTree(extracted, release, signal)
        await deps.probe(join(extracted, binaryPath), signal)
        signal.throwIfAborted()
        // 若另一个窗口已完成，则直接复用。仅替换已经核验为损坏的本版本，不触碰其他版本或系统安装。
        let backup = ''
        if (await existsDirectory(target)) {
          let valid = false
          try {
            await verifyTree(target, release, signal)
            valid = true
          } catch (e) {
            signal.throwIfAborted()
            if ((e as Error).message === unsafe) throw e
          }
          if (valid) return await managed()
          backup = join(root, '.damaged-' + randomUUID())
          await rename(target, backup)
        }
        try {
          await rename(extracted, target)
        } catch (error) {
          if (!(await existsDirectory(target))) {
            if (backup) await rename(backup, target)
            throw error
          }
          await verifyTree(target, release, signal)
        }
        const result = await managed()
        if (backup) {
          // 只清理由本次替换、与旧清单完全一致的副本。未知文件或校验失败时保留现场。
          const host = 'bin/' + codeModeHost(process.platform === 'win32')
          try {
            await verifyTree(
              backup,
              { ...release, files: release.files.filter((f) => f.path !== host) },
              signal
            )
            await rm(backup, { recursive: true, maxRetries: 3 })
          } catch {
            signal.throwIfAborted()
          }
        }
        return result
      } finally {
        await rm(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
      }
    } catch (e) {
      signal.throwIfAborted()
      throw managedError(e, '无法准备 Codex。请检查网络、磁盘空间或专用目录的读写权限，然后重试。')
    }
  }
}

export const prepareRuntime = makePreparer({
  lookup: probeCodex,
  probe: probeBinary,
  download: downloadVerified,
  directory: runtimeDirectory,
  packages: RELEASES
})
