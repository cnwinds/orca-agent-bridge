import { Fault, fault } from '../core/diagnostics.ts'
import { systemCode } from '../core/runtime-io.ts'
import { pluginVersion } from '../core/version.ts'
import { safeUpdateDetails, type UpdateStep } from './detail.ts'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { cleanEnv } from '../core/platform.ts'
import { files, newer, readRelease, verifyRelease } from './release.ts'

const key = 'local.device-bridge'
const run = promisify(execFile)
type Package = Map<string, Buffer>
type Command = 'list' | 'install'
type Cli = (command: Command, target?: string, approval?: string) => Promise<Record<string, unknown>>

function commandStep(command: Command): UpdateStep {
  return command === 'list' ? 'orca_list' : 'orca_update'
}

function problem(updateStep: UpdateStep, error?: unknown) {
  if (error instanceof Fault) return error
  if (updateStep === 'signature' || updateStep === 'version')
    return fault('UPDATE_INVALID', { updateStep })
  const e = error as { statusCode?: number; code?: unknown; killed?: boolean } | undefined
  const command = updateStep === 'orca_list' || updateStep === 'orca_update'
  const exit = command && typeof e?.code === 'number' ? e.code : undefined
  const timedOut = (error instanceof Error && error.name === 'AbortError') || e?.killed === true
  let reason = timedOut ? 'ETIMEDOUT' : systemCode(error)
  if (command && !timedOut) {
    const answer = cliResponse((error as { stdout?: unknown })?.stdout)
    const code = record(answer?.error) ? answer.error.code : undefined
    if (code === 'approval_required' || code === 'approval_stale' || code === 'git_auth_failed')
      reason = code.toUpperCase()
    else if (exit === 3 && updateStep !== 'orca_list') reason = 'APPROVAL_REQUIRED'
  }
  return fault(
    'UPDATE_INSTALL',
    safeUpdateDetails('UPDATE_INSTALL', {
      updateStep,
      systemCode: reason,
      exit,
      http: e?.statusCode
    })
  )
}

function checked<T>(step: UpdateStep, run: () => T): T {
  try {
    return run()
  } catch (error) {
    throw problem(step, error)
  }
}

async function invoke(cli: Cli, command: Command, target?: string, approval?: string) {
  try {
    return await cli(command, target, approval)
  } catch (error) {
    throw problem(commandStep(command), error)
  }
}

// stdout 可能包含本机目录和命令，只按 Orca 的 JSON 结构读取。
function cliResponse(stdout: unknown) {
  if (typeof stdout !== 'string') return
  try {
    const answer: unknown = JSON.parse(stdout)
    if (record(answer)) return answer
  } catch {}
}

function folder(path: string, allowRoot = false) {
  if (
    !isAbsolute(path) ||
    /^[\\/]{2}|[\x00-\x1f]/.test(path) ||
    path !== resolve(path) ||
    (!allowRoot && dirname(path) === path) ||
    !lstatSync(path).isDirectory() ||
    relative(realpathSync.native(path), path) !== ''
  )
    throw Error('只支持无链接的本地文件夹。')
}
function contains(root: string, path: string) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

// 使用 Orca 宿主自带的 CLI 和当前配置，避免从项目目录、PATH、远端消息中查找可执行文件。
function localCli(profile: string, explicit?: string): Cli {
  const resources =
    process.env.ORCA_APP_RESOURCES_PATH ||
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ||
    join(dirname(process.execPath), process.platform === 'darwin' ? '../Resources' : 'resources')
  const name =
    process.platform === 'win32' ? 'orca.exe' : process.platform === 'darwin' ? 'orca' : 'orca-ide'
  const binary = explicit ?? join(resources, 'bin', name)
  if (!isAbsolute(binary) || /^[\\/]{2}/.test(binary)) throw problem('orca_cli')
  const stat = lstatSync(binary, { throwIfNoEntry: false })
  if (!stat?.isFile() || relative(realpathSync.native(binary), binary) !== '')
    throw Error('未找到本机 Orca 随附的命令行程序，请使用桌面版 Orca。')
  const env = { ...cleanEnv(), ORCA_USER_DATA_PATH: profile }
  return async (command, target, approval) => {
    if (command === 'install') folder(target!)
    const args = [
      'plugin',
      command,
      ...(command === 'install' ? [target!] : []),
      ...(approval ? ['--approve', approval] : []),
      '--environment',
      'local',
      '--json'
    ]
    const { stdout } = await run(binary, args, {
      env,
      cwd: dirname(binary),
      shell: false,
      windowsHide: true,
      timeout: 90000,
      maxBuffer: 8 * 1024 * 1024
    })
    const answer = cliResponse(stdout)
    if (answer?.ok !== true || !record(answer.result))
      throw fault('UPDATE_INSTALL', {
        updateStep: command === 'list' ? 'orca_list' : 'orca_confirm',
        systemCode: 'INVALID_RESPONSE'
      })
    return answer.result
  }
}

function checkCopy(path: string, data: Package) {
  folder(path)
  const copy = readRelease(path)
  if (files.some((name) => !copy.get(name)?.equals(data.get(name)!))) throw Error('插件副本已更改。')
}
function ensureIdle(idle: () => boolean) {
  if (!idle()) throw problem('idle')
}

// 与 Orca 的 plugin-content-hash.ts 一致，长度前缀使用 8 字节大端序。
function orcaHash(data: Package) {
  const hash = createHash('sha256').update('orca-plugin-tree-v1\0')
  for (const name of [...files].sort()) {
    for (const part of [Buffer.from(name), data.get(name)!]) {
      const size = Buffer.alloc(8)
      size.writeBigUInt64BE(BigInt(part.length))
      hash.update(size).update(part)
    }
  }
  return hash.digest('hex')
}

// 新版签名清单声明发布者。Orca 沿用同一目录原有的身份，兼容早期 local 安装。
const publishedKey = 'cnwinds.device-bridge'
const officialRepo = 'https://github.com/cnwinds/orca-agent-bridge'
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function installedEntry(list: Record<string, unknown>) {
  const entries = Array.isArray(list.plugins)
    ? list.plugins.filter((p) => p?.pluginKey === key || p?.pluginKey === publishedKey)
    : []
  if (entries.length !== 1) throw problem('copies')
  return entries[0]
}

function sourceOf(list: Record<string, unknown>, pluginKey: string, installed: string, hash: string) {
  const p = installedEntry(list)
  const s = p.source
  if (
    p.pluginKey !== pluginKey ||
    p.version !== installed ||
    (p.status !== 'running' && p.status !== 'idle') ||
    p.isDev ||
    p.needsReconsent ||
    s?.contentHash !== hash ||
    typeof s.reference !== 'string'
  )
    throw problem('source')
  if (s.kind === 'local-path') return { kind: 'folder' as const, path: s.reference as string }
  if (
    pluginKey !== publishedKey ||
    s.kind !== 'git' ||
    typeof s.resolvedCommit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(s.resolvedCommit) ||
    (s.url !== undefined && s.url !== s.reference) ||
    ![officialRepo, officialRepo + '/', officialRepo + '.git', officialRepo + '.git/'].includes(
      s.reference
    )
  )
    throw problem('git_source')
  // 只读本机来源记录。旧仓库地址绝不作为安装参数传出。
  return { kind: 'git' as const, url: s.reference as string, commit: s.resolvedCommit as string }
}

function checkOriginal(plugins: string, source: string, previous: Package) {
  checked('source_check', () => {
    if (contains(plugins, source) || contains(source, plugins)) throw Error()
    checkCopy(source, previous)
  })
}

function writePackage(stage: string, data: Package) {
  for (const name of files) {
    const path = join(stage, name)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, data.get(name)!, { flag: 'wx', mode: 0o600 })
  }
}

function removeStaged(stage: string, data: Package) {
  checkCopy(stage, data)
  for (const name of files) unlinkSync(join(stage, name))
  for (const part of new Set(files.map((name) => dirname(name)).filter((x) => x !== '.')))
    rmdirSync(join(stage, part))
  rmdirSync(stage)
}

function sameAccess(previous: Package, data: Package) {
  const manifest = (pkg: Package) => JSON.parse(pkg.get('orca-plugin.json')!.toString('utf8'))
  const old = manifest(previous)
  const next = manifest(data)
  if (next.publisher !== 'cnwinds' || (old.publisher !== undefined && old.publisher !== next.publisher))
    return false
  for (const field of ['publisher', 'version', 'description', 'name']) {
    delete old[field]
    delete next[field]
  }
  return isDeepStrictEqual(old, next)
}

function confirmInstall(
  result: Record<string, unknown>,
  pluginKey: string,
  version: string,
  data: Package,
  changed: boolean
) {
  if (
    result.pluginKey !== pluginKey ||
    result.version !== version ||
    result.contentHash !== orcaHash(data) ||
    result.resolvedCommit !== null ||
    (result.approval !== 'kept' &&
      !(changed && ['approved', 'already-approved'].includes(String(result.approval))))
  )
    throw problem('orca_confirm')
}

// 仅在工作机本人确认过本次签名包、来源切换且没有扩权时使用本机 Orca 刚返回的审批指纹。
function migrationApproval(
  error: unknown,
  from: string,
  source: string,
  installed: string,
  version: string,
  data: Package
) {
  const answer = record(error) && error.code === 3 ? cliResponse(error.stdout) : undefined
  const detail =
    record(answer?.error) && answer.error.code === 'approval_required' ? answer.error.data : undefined
  if (
    !record(detail) ||
    detail.pluginKey !== publishedKey ||
    detail.version !== version ||
    detail.contentIdentity !== orcaHash(data) ||
    detail.isDev !== false ||
    detail.action !== 'install' ||
    !record(detail.source) ||
    detail.source.kind !== 'local-path' ||
    detail.source.path !== source ||
    !record(detail.update) ||
    detail.update.fromVersion !== installed ||
    !record(detail.update.repositoryMoved) ||
    detail.update.repositoryMoved.from !== from ||
    detail.update.repositoryMoved.to !== source ||
    typeof detail.approvalFingerprint !== 'string' ||
    !/^ap1-[a-zA-Z0-9_-]{16,128}$/.test(detail.approvalFingerprint)
  )
    return
  const growth = detail.update.growth
  if (
    !record(growth) ||
    growth.execution ||
    !Array.isArray(growth.contributions) ||
    growth.contributions.length ||
    !Array.isArray(growth.capabilities) ||
    growth.capabilities.length
  )
    return
  return detail.approvalFingerprint
}

async function changeSource(
  profile: string,
  from: string,
  data: Package,
  installed: string,
  version: string,
  cli: Cli,
  recheck: () => Promise<void>
) {
  const source = checked('staging', () => mkdtempSync(join(profile, 'device-bridge-source-')))
  let installing = false
  try {
    checked('staging', () => writePackage(source, data))
    const check = async () => {
      await recheck()
      checked('staging_check', () => checkCopy(source, data))
    }
    await check()
    let result: Record<string, unknown>
    try {
      installing = true
      result = await cli('install', source)
    } catch (error) {
      if (record(error) && error.code === 3) installing = false
      const fingerprint = migrationApproval(error, from, source, installed, version, data)
      if (!fingerprint) throw problem('orca_update', error)
      await check()
      installing = true
      result = await invoke(cli, 'install', source, fingerprint)
    }
    confirmInstall(result, publishedKey, version, data, true)
  } catch (error) {
    // 请求可能已被宿主接受时保留目录，避免删除新的持久来源。
    if (!installing) {
      try {
        removeStaged(source, data)
      } catch {}
    }
    throw error
  }
}

// 供无法升级的旧工作机随新版 ZIP 独立运行。不需要启用管理通道，不改文件或审批。
async function inspectSource(target: string, profile: string, list: Record<string, unknown>) {
  const entry = installedEntry(list)
  const hash = entry?.source?.contentHash
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw problem('layout')
  const plugins = join(profile, 'plugins')
  const current = join(plugins, entry.pluginKey, hash)
  const previous = checked('installed', () => readRelease(current))
  const installed = checked('installed', () => verifyRelease(previous))
  if (orcaHash(previous) !== hash) throw problem('installed')
  const source = sourceOf(list, entry.pluginKey, installed, hash)
  if (source.kind === 'folder') checkOriginal(plugins, source.path, previous)
  const available = newer(target, installed)
  return {
    installed,
    target,
    source: source.kind,
    newer: available,
    message:
      '本机安装来源和签名核对通过。' +
      (source.kind === 'git' ? '首次切换为中心提供的本地包时需在工作机确认。' : '') +
      (available ? '' : '同目录插件版本没有高于已装版本。') +
      '未尝试写入、换名或安装。'
  }
}

export async function checkUpdateSource(directory: string) {
  const data = checked('signature', () => readRelease(directory))
  const target = checked('signature', () => verifyRelease(data))
  if (target !== pluginVersion) throw problem('version')
  const win = process.platform === 'win32'
  const profile =
    process.env.ORCA_USER_DATA_PATH ||
    (win && process.env.APPDATA ? join(process.env.APPDATA, 'orca') : '')
  if (!profile) throw problem('profile')
  const binary =
    process.env.ORCA_CLI_COMMAND ||
    (win && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe')
      : undefined)
  checked('profile', () => folder(profile))
  const cli = checked('orca_cli', () => localCli(profile, binary))
  return inspectSource(target, profile, await invoke(cli, 'list'))
}

// 独立的同盘暂存目录只含新包和换下的原副本。升级会关闭旧 Worker，不能依赖它收到成功应答。
async function install(
  incoming: Package,
  currentDir: string,
  idle: () => boolean,
  profile: string,
  cli: Cli,
  rename: (from: string, to: string) => void = renameSync,
  confirmed = false
): Promise<void | 'confirm-source'> {
  ensureIdle(idle)
  checked('profile', () => folder(profile))
  checked('installed', () => folder(currentDir))
  const version = checked('signature', () => verifyRelease(incoming))
  // 校验与暂存之间要等 CLI 应答，后续只使用已校验内容的快照。
  const data = new Map(files.map((name) => [name, Buffer.from(incoming.get(name)!)]))
  const previous = checked('installed', () => readRelease(currentDir))
  const installed = checked('installed', () => verifyRelease(previous))
  if (!newer(version, installed)) throw problem('version')
  const plugins = join(profile, 'plugins')
  const hash = basename(currentDir)
  const pluginKey = basename(dirname(currentDir))
  if (
    (pluginKey !== key && pluginKey !== publishedKey) ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    relative(join(plugins, pluginKey, hash), currentDir) !== ''
  )
    throw problem('layout')
  if (orcaHash(previous) !== hash) throw problem('installed')
  const readSource = async () => sourceOf(await invoke(cli, 'list'), pluginKey, installed, hash)
  const before = await readSource()
  const recheck = async () => {
    if (!isDeepStrictEqual(before, await readSource())) throw problem('source_changed')
    checked('installed', () => checkCopy(currentDir, previous))
    ensureIdle(idle)
  }
  if (before.kind === 'git') {
    if (!sameAccess(previous, data)) throw problem('source_access')
    if (!confirmed) return 'confirm-source'
    ensureIdle(idle)
    return changeSource(profile, before.url, data, installed, version, cli, recheck)
  }
  if (confirmed) throw problem('source_changed')
  const source = before.path
  checkOriginal(plugins, source, previous)
  ensureIdle(idle)
  const transaction = checked('staging', () =>
    mkdtempSync(join(dirname(source), '.orca-device-bridge-'))
  )
  const stage = join(transaction, 'new')
  const backup = join(transaction, 'previous')
  // Windows 文件扫描器偶尔短时占用刚换名的目录。每次重试都重新核对两端，回滚也不覆盖已有路径。
  async function move(from: string, to: string, expected: Package, installing = false) {
    for (let attempt = 0; ; attempt++) {
      folder(dirname(to), true)
      checkCopy(from, expected)
      if (installing) ensureIdle(idle)
      try {
        if (lstatSync(to, { throwIfNoEntry: false })) throw Error('安装目录已改变，请检查安装来源。')
        rename(from, to)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (!code || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw error
        if (attempt >= 6) throw error
        await delay(30 * 2 ** attempt)
      }
    }
  }
  let moved = false
  let swapped = false
  let step: UpdateStep = 'staging'
  try {
    mkdirSync(stage, { mode: 0o700 })
    writePackage(stage, data)
    step = 'staging_check'
    checkCopy(stage, data)
    await recheck()
    step = 'backup'
    await move(source, backup, previous, true)
    moved = true
    checkCopy(backup, previous)
    step = 'replace'
    await move(stage, source, data, true)
    swapped = true
    step = 'replaced_check'
    checkCopy(source, data)
    ensureIdle(idle)
    step = 'orca_update'
    // 显式提供本地目录，防止按插件编号更新时宿主改从 Git 拉取。
    const result = await invoke(cli, 'install', source)
    confirmInstall(result, pluginKey, version, data, false)
  } catch (error) {
    const first = problem(step, error)
    // 中途如有外部写入，保留两份数据，绝不覆盖后来出现的文件。
    if (moved) {
      try {
        checkCopy(backup, previous)
        if (swapped) {
          await move(source, stage, data)
        }
        await move(backup, source, previous)
      } catch (rollbackError) {
        throw fault(
          'UPDATE_ROLLBACK',
          safeUpdateDetails('UPDATE_ROLLBACK', {
            updateStep: 'rollback',
            failedStep: first.details.updateStep,
            systemCode: systemCode(rollbackError)
          })
        )
      }
    }
    try {
      removeStaged(stage, data)
      rmdirSync(transaction)
    } catch {
      /* 保留未写完或被其他进程更改的暂存目录。 */
    }
    throw first
  }
}

export async function installUpdate(
  data: Package,
  currentDir: string,
  idle: () => boolean,
  confirmed = false
): Promise<void | 'confirm-source'> {
  const profile = process.env.ORCA_USER_DATA_PATH
  if (!profile) throw problem('profile')
  return install(
    data,
    currentDir,
    idle,
    profile,
    checked('orca_cli', () => localCli(profile)),
    renameSync,
    confirmed
  )
}
