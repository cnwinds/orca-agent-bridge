import { Fault, fault } from '../core/diagnostics.ts'
import { systemCode } from '../core/runtime-io.ts'
import { pluginVersion } from '../core/version.ts'
import { safeUpdateDetails, type UpdateStep } from './detail.ts'
import { createHash } from 'node:crypto'
import { get } from 'node:https'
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
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { cleanEnv } from '../core/platform.ts'
import { files, newer, readRelease, verifyRelease } from './release.ts'

const key = 'local.device-bridge'
const run = promisify(execFile)
type Package = Map<string, Buffer>
type Command = 'list' | 'update' | 'install'
type Cli = (command: Command, target?: string) => Promise<Record<string, unknown>>

function commandStep(command: Command): UpdateStep {
  return command === 'list' ? 'orca_list' : command === 'install' ? 'git_install' : 'orca_update'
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

async function invoke(cli: Cli, command: Command, target?: string) {
  try {
    return await cli(command, target)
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
  return async (command, target) => {
    const args = [
      'plugin',
      command,
      ...(command === 'update' ? [key] : command === 'install' ? [target!] : []),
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

// Git URL 安装只能从已信任仓库读取固定版本。直接 update 会选最新标签，存在版本竞态。
const gitKey = 'cnwinds.device-bridge'
const repo = 'cnwinds/orca-agent-bridge'
const httpsRepo = 'https://github.com/' + repo
const github = 'https://api.github.com/repos/' + repo + '/git/'
const commitId = /^[0-9a-f]{40}$/
type Lookup = (url: string) => Promise<unknown>

function githubJson(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = get(
      url,
      {
        signal: AbortSignal.timeout(20000),
        agent: false,
        rejectUnauthorized: true,
        headers: { 'user-agent': 'Orca-Agent-Bridge', accept: 'application/vnd.github+json' }
      },
      (res) => {
        res.on('error', reject)
        if (res.statusCode !== 200) {
          res.destroy()
          return reject(Object.assign(Error(), { statusCode: res.statusCode }))
        }
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 65536) return res.destroy(Error())
          chunks.push(chunk)
        })
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch (e) {
            reject(e)
          }
        })
      }
    )
    req.on('error', reject)
  })
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// 发布清单的 Ed25519 签名与各文件 SHA-256 已验证。Git 对象 ID 只用于核对该提交是否装入同一批字节。
function gitTreeMatches(value: unknown, commit: string, data: Package) {
  if (!record(value) || value.sha !== commit || value.truncated !== false || !Array.isArray(value.tree))
    return false
  const missing = new Set([...files, 'src', 'launchers'])
  for (const item of value.tree) {
    if (!record(item) || typeof item.path !== 'string' || !missing.delete(item.path)) return false
    const bytes = data.get(item.path)
    if (!bytes) {
      if (item.type !== 'tree' || item.mode !== '040000') return false
      continue
    }
    const executable = item.path.startsWith('launchers/') && !item.path.endsWith('.exe')
    if (
      item.type !== 'blob' ||
      item.mode !== (executable ? '100755' : '100644') ||
      item.size !== bytes.length ||
      item.sha !==
        createHash('sha1')
          .update('blob ' + bytes.length + '\0')
          .update(bytes)
          .digest('hex')
    )
      return false
  }
  return missing.size === 0
}

async function releaseCommit(data: Package, version: string, lookup: Lookup) {
  const tag = 'tags/v' + version
  let step: UpdateStep = 'git_ref'
  try {
    const ref = await lookup(github + 'ref/' + tag)
    if (
      !record(ref) ||
      ref.ref !== 'refs/' + tag ||
      !record(ref.object) ||
      ref.object.type !== 'commit' ||
      typeof ref.object.sha !== 'string' ||
      !commitId.test(ref.object.sha)
    )
      throw Error()
    const commit = ref.object.sha
    step = 'git_tree'
    const tree = await lookup(github + 'trees/' + commit + '?recursive=1')
    if (gitTreeMatches(tree, commit, data)) return commit
  } catch (error) {
    throw problem(step, error)
  }
  throw problem('git_mismatch')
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

function gitSource(result: Record<string, unknown>, installed: string, hash: string) {
  const entries = Array.isArray(result.plugins)
    ? result.plugins.filter((p) => p?.pluginKey === gitKey)
    : []
  const entry = entries.length === 1 ? entries[0] : undefined
  const s = entry?.source
  // Orca 解析粘贴的 URL 时已去掉 #ref，列表中仅有原仓库和实际提交。
  if (
    entry?.version !== installed ||
    (entry.status !== 'running' && entry.status !== 'idle') ||
    entry.isDev ||
    entry.needsReconsent ||
    s?.kind !== 'git' ||
    s.contentHash !== hash ||
    typeof s.resolvedCommit !== 'string' ||
    !commitId.test(s.resolvedCommit) ||
    typeof s.reference !== 'string' ||
    (s.url !== undefined && s.url !== s.reference) ||
    ![httpsRepo, httpsRepo + '/', httpsRepo + '.git', httpsRepo + '.git/'].includes(s.reference)
  )
    throw problem('git_source')
  return { url: s.reference as string, commit: s.resolvedCommit as string }
}

async function installGit(
  currentDir: string,
  hash: string,
  installed: string,
  version: string,
  data: Package,
  idle: () => boolean,
  cli: Cli,
  lookup: Lookup
) {
  const before = gitSource(await invoke(cli, 'list'), installed, hash)
  ensureIdle(idle)
  const commit = await releaseCommit(data, version, lookup)
  const after = gitSource(await invoke(cli, 'list'), installed, hash)
  if (
    before.url !== after.url ||
    before.commit !== after.commit ||
    before.commit === commit ||
    checked('installed', () => orcaHash(readRelease(currentDir))) !== hash
  )
    throw problem('source_changed')
  ensureIdle(idle)
  // 宿主按精确提交重新安装并核对原授权。新增权限仍须本人在 Orca 手动批准。
  const result = await invoke(cli, 'install', before.url + '#' + commit)
  if (
    result.pluginKey !== gitKey ||
    result.version !== version ||
    result.resolvedCommit !== commit ||
    result.contentHash !== orcaHash(data) ||
    result.approval !== 'kept'
  )
    throw problem('orca_confirm')
}

function folderSource(result: Record<string, unknown>, installed: string, hash: string) {
  const entries = Array.isArray(result.plugins) ? result.plugins.filter((p) => p?.pluginKey === key) : []
  const p = entries.length === 1 ? entries[0] : undefined
  const source = p?.source
  if (
    p?.version !== installed ||
    (p.status !== 'running' && p.status !== 'idle') ||
    source?.kind !== 'local-path' ||
    source.contentHash !== hash ||
    typeof source.reference !== 'string'
  )
    throw problem('source')
  return source.reference as string
}

function checkOriginal(plugins: string, source: string, previous: Package) {
  checked('source_check', () => {
    if (contains(plugins, source) || contains(source, plugins)) throw Error()
    checkCopy(source, previous)
  })
}

// 供无法升级的旧工作机随新版 ZIP 独立运行。不需要启用管理通道，不改文件或审批。
async function inspectSource(
  data: Package,
  target: string,
  profile: string,
  list: Record<string, unknown>,
  lookup: Lookup
) {
  const entries = Array.isArray(list.plugins)
    ? list.plugins.filter((p) => p?.pluginKey === key || p?.pluginKey === gitKey)
    : []
  if (entries.length !== 1) throw problem('copies')
  const entry = entries[0]
  const hash = entry?.source?.contentHash
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw problem('layout')
  const plugins = join(profile, 'plugins')
  const current = join(plugins, entry.pluginKey, hash)
  const previous = checked('installed', () => readRelease(current))
  const installed = checked('installed', () => verifyRelease(previous))
  const git = entry.pluginKey === gitKey
  if (git) {
    if (orcaHash(previous) !== hash) throw problem('installed')
    const source = gitSource(list, installed, hash)
    if (newer(target, installed) && (await releaseCommit(data, target, lookup)) === source.commit)
      throw problem('source_changed')
  } else {
    checkOriginal(plugins, folderSource(list, installed, hash), previous)
  }
  const available = newer(target, installed)
  return {
    installed,
    target,
    source: git ? 'git' : 'folder',
    newer: available,
    message:
      '安装来源和签名核对通过。' +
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
  return inspectSource(data, target, profile, await invoke(cli, 'list'), githubJson)
}

// 独立的同盘暂存目录只含新包和换下的原副本。升级会关闭旧 Worker，不能依赖它收到成功应答。
async function install(
  incoming: Package,
  currentDir: string,
  idle: () => boolean,
  profile: string,
  cli: Cli,
  rename: (from: string, to: string) => void = renameSync,
  lookup: Lookup = githubJson
): Promise<void> {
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
  if (/^[a-f0-9]{64}$/.test(hash) && relative(join(plugins, gitKey, hash), currentDir) === '') {
    if (orcaHash(previous) !== hash) throw problem('installed')
    return installGit(currentDir, hash, installed, version, data, idle, cli, lookup)
  }
  if (!/^[a-f0-9]{64}$/.test(hash) || relative(join(plugins, key, hash), currentDir) !== '')
    throw problem('layout')
  const source = folderSource(await invoke(cli, 'list'), installed, hash)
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
    for (const name of files) {
      const path = join(stage, name)
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, data.get(name)!, { flag: 'wx', mode: 0o600 })
    }
    step = 'staging_check'
    checkCopy(stage, data)
    if (folderSource(await invoke(cli, 'list'), installed, hash) !== source)
      throw problem('source_changed')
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
    const result = await invoke(cli, 'update')
    if (result.pluginKey !== key || result.version !== version || result.status !== 'updated')
      throw problem('orca_confirm')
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
      checkCopy(stage, data)
      for (const name of files) unlinkSync(join(stage, name))
      for (const part of new Set(files.map((name) => dirname(name)).filter((x) => x !== '.')))
        rmdirSync(join(stage, part))
      rmdirSync(stage)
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
  idle: () => boolean
): Promise<void> {
  const profile = process.env.ORCA_USER_DATA_PATH
  if (!profile) throw problem('profile')
  await install(
    data,
    currentDir,
    idle,
    profile,
    checked('orca_cli', () => localCli(profile))
  )
}
