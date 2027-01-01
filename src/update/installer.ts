import { Fault, fault } from '../core/diagnostics.ts'
import { systemCode } from '../core/runtime-io.ts'
import { pluginVersion } from '../core/version.ts'
import { safeUpdateDetails, type UpdateStep } from './detail.ts'
import { orcaHash, officialRepo, verifyGitInstall } from './git.ts'
import { gitProof } from './proof.ts'
import type { Install } from './channel.ts'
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
type Command = 'list' | 'install' | 'git'
type Cli = (command: Command, target?: string, approval?: string) => Promise<Record<string, unknown>>

function commandStep(command: Command): UpdateStep {
  return command === 'list' ? 'orca_list' : command === 'git' ? 'git_install' : 'orca_update'
}

function problem(updateStep: UpdateStep, error?: unknown) {
  if (error instanceof Fault) return error
  if (updateStep === 'signature' || updateStep === 'version')
    return fault('UPDATE_INVALID', { updateStep })
  const e = error as { statusCode?: number; code?: unknown; killed?: boolean } | undefined
  const command =
    updateStep === 'orca_list' || updateStep === 'orca_update' || updateStep === 'git_install'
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
    if (
      command === 'git' &&
      !/^https:\/\/github\.com\/cnwinds\/orca-agent-bridge(?:\.git)?\/?#[0-9a-f]{40}$/.test(target ?? '')
    )
      throw problem('git_source')
    const args = [
      'plugin',
      command === 'git' ? 'install' : command,
      ...(command !== 'list' ? [target!] : []),
      ...(command === 'install' && approval ? ['--approve', approval] : []),
      '--environment',
      'local',
      '--json'
    ]
    const { stdout } = await run(binary, args, {
      env,
      cwd: dirname(binary),
      shell: false,
      windowsHide: true,
      timeout: command === 'git' ? 180000 : 90000,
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

// 新版签名清单声明发布者。Orca 沿用同一目录原有的身份，兼容早期 local 安装。
const publishedKey = 'cnwinds.device-bridge'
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
  // 只允许 Orca 本机保存的官方仓库地址，不接受中心指定地址。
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

function confirmInstall(
  result: Record<string, unknown>,
  pluginKey: string,
  version: string,
  hash: string,
  commit: string | null,
  changed = false
) {
  if (
    result.pluginKey !== pluginKey ||
    result.version !== version ||
    result.contentHash !== hash ||
    result.resolvedCommit !== commit ||
    (result.approval !== 'kept' &&
      !(changed && (result.approval === 'approved' || result.approval === 'already-approved')))
  )
    throw problem('orca_confirm')
}

function sameAccess(previous: Package, data: Package) {
  function identity(pkg: Package) {
    const manifest = JSON.parse(pkg.get('orca-plugin.json')!.toString('utf8'))
    if (manifest.publisher !== 'cnwinds') throw problem('source_access')
    for (const field of ['version', 'description', 'name']) delete manifest[field]
    return manifest
  }
  return isDeepStrictEqual(identity(previous), identity(data))
}

// 仅接受本机 Orca 对本次签名包、原官方仓库与本机新建目录给出的无扩权迁移审批。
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
    (growth.execution !== null && growth.execution !== false) ||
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
    confirmInstall(result, publishedKey, version, orcaHash(data), null, true)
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

// 本机判定安装方式，不能按插件身份猜测。新版文件夹与 Git 使用相同的发布者。
export async function updateSource(currentDir: string) {
  const profile = process.env.ORCA_USER_DATA_PATH
  if (!profile) throw problem('profile')
  checked('profile', () => folder(profile))
  const cli = checked('orca_cli', () => localCli(profile))
  return (await inspectSource(pluginVersion, profile, await invoke(cli, 'list'), currentDir)).source
}

// 供无法升级的旧工作机随新版 ZIP 独立运行。不需要启用管理通道，不改文件或审批。
async function inspectSource(
  target: string,
  profile: string,
  list: Record<string, unknown>,
  runningDir?: string
) {
  const entry = installedEntry(list)
  const hash = entry?.source?.contentHash
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw problem('layout')
  const plugins = join(profile, 'plugins')
  const current = join(plugins, entry.pluginKey, hash)
  if (runningDir && relative(current, runningDir) !== '') throw problem('source_changed')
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
      (source.kind === 'git'
        ? '当前为 Git 安装，后续来源由配对中心的策略决定。'
        : '后续由中心传送完整插件。') +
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
  const cli = managementCli(profile)
  return inspectSource(target, profile, await invoke(cli, 'list'))
}

function managementCli(profile: string) {
  const win = process.platform === 'win32'
  const binary =
    process.env.ORCA_CLI_COMMAND ||
    (win && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe')
      : undefined)
  checked('profile', () => folder(profile))
  return checked('orca_cli', () => localCli(profile, binary))
}

// 从独立管理进程运行。先验签和核对来源，排空完成后才允许宿主重载。
export async function prepareCenterUpgrade(directory: string, profile: string) {
  return prepareUpgrade(directory, profile, managementCli(profile), gitProof)
}

async function prepareUpgrade(directory: string, profile: string, cli: Cli, proofFor: typeof gitProof) {
  const data = checked('signature', () => readRelease(directory))
  const version = checked('signature', () => verifyRelease(data))
  if (version !== pluginVersion) throw problem('version')
  const list = await invoke(cli, 'list')
  const source = await inspectSource(version, profile, list)
  if (!source.newer) throw problem('version')
  const entry = installedEntry(list)
  const current = join(profile, 'plugins', entry.pluginKey, entry.source.contentHash)
  const hash = orcaHash(data)
  const git =
    source.source === 'git' ? { version, hash, proof: await proofFor(version, hash) } : undefined
  return {
    installed: source.installed,
    version,
    async apply(seal: () => Promise<void>, valid: () => boolean) {
      // Git 和目录安装共用原来的签名、来源、回执与回滚检查。提交前再次询问运行中的中心。
      const guarded: Cli = async (command, target, approval) => {
        if (command !== 'list') await seal()
        return cli(command, target, approval)
      }
      await install(git ? new Map() : data, current, valid, profile, guarded, renameSync, git)
    }
  }
}

// 独立的同盘暂存目录只含新包和换下的原副本。升级会关闭旧 Worker，不能依赖它收到成功应答。
async function install(
  incoming: Package,
  currentDir: string,
  idle: () => boolean,
  profile: string,
  cli: Cli,
  rename: (from: string, to: string) => void = renameSync,
  git?: Parameters<Install>[3],
  switchFromGit = false
): Promise<void> {
  ensureIdle(idle)
  checked('profile', () => folder(profile))
  checked('installed', () => folder(currentDir))
  const proof = git && checked('git_mismatch', () => verifyGitInstall(git.proof, git.version, git.hash))
  if (proof && incoming.size) throw problem('git_mismatch')
  const version = proof?.version ?? checked('signature', () => verifyRelease(incoming))
  // 校验与暂存之间要等 CLI 应答，后续只使用已校验内容的快照。
  const data = proof
    ? new Map<string, Buffer>()
    : new Map(files.map((name) => [name, Buffer.from(incoming.get(name)!)]))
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
  if (switchFromGit === true) {
    if (proof || before.kind !== 'git') throw problem('source_changed')
    if (!sameAccess(previous, data)) throw problem('source_access')
    return changeSource(profile, before.url, data, installed, version, cli, recheck)
  }
  if (before.kind === 'git') {
    if (!proof || proof.commit === before.commit) throw problem('source_changed')
    await recheck()
    // 仅交给宿主一次。网络失败或回执丢失时，不能盲目重放已经开始的安装。
    const result = await invoke(cli, 'git', before.url + '#' + proof.commit)
    return confirmInstall(result, pluginKey, version, proof.contentHash, proof.commit)
  }
  if (proof) throw problem('source_changed')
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
    confirmInstall(result, pluginKey, version, orcaHash(data), null)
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
  git?: Parameters<Install>[3],
  switchFromGit = false
): Promise<void> {
  const profile = process.env.ORCA_USER_DATA_PATH
  if (!profile) throw problem('profile')
  return install(
    data,
    currentDir,
    idle,
    profile,
    checked('orca_cli', () => localCli(profile)),
    renameSync,
    git,
    switchFromGit
  )
}
