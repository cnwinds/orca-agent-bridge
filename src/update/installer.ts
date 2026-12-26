import { fault } from '../core/diagnostics.ts'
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
function localCli(profile: string): Cli {
  const resources =
    process.env.ORCA_APP_RESOURCES_PATH ||
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ||
    join(dirname(process.execPath), process.platform === 'darwin' ? '../Resources' : 'resources')
  const name =
    process.platform === 'win32' ? 'orca.exe' : process.platform === 'darwin' ? 'orca' : 'orca-ide'
  const binary = join(resources, 'bin', name)
  const stat = lstatSync(binary, { throwIfNoEntry: false })
  if (
    !isAbsolute(resources) ||
    /^[\\/]{2}/.test(resources) ||
    !stat?.isFile() ||
    relative(realpathSync.native(binary), binary) !== ''
  )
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
    }).catch((err) => {
      if (err.code === 3) throw Error('新版需要 Orca 重新批准，请核对权限后手动更新。')
      throw Error('本机 Orca 未能完成插件操作，请检查插件状态。')
    })
    const answer = JSON.parse(stdout)
    if (answer?.ok !== true || !answer.result) throw Error('本机 Orca 未能确认插件状态。')
    return answer.result
  }
}

function checkCopy(path: string, data: Package) {
  folder(path)
  const copy = readRelease(path)
  if (files.some((name) => !copy.get(name)?.equals(data.get(name)!))) throw Error('插件副本已更改。')
}
function ensureIdle(idle: () => boolean) {
  if (!idle()) throw Error('设备桥有任务或设置已更改，已暂停更新。')
}

// Git URL 安装只能从已信任仓库读取固定版本。直接 update 会选最新标签，存在版本竞态。
const gitKey = 'cnwinds.device-bridge'
const repo = 'cnwinds/orca-agent-bridge'
const httpsRepo = 'https://github.com/' + repo
const github = 'https://api.github.com/repos/' + repo + '/git/'
const commitId = /^[0-9a-f]{40}$/
type Lookup = (url: string) => Promise<unknown>
const githubLimit = Symbol('github-limit')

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
          return reject(res.statusCode === 429 || res.statusCode === 403 ? githubLimit : Error())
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
    const tree = await lookup(github + 'trees/' + commit + '?recursive=1')
    if (gitTreeMatches(tree, commit, data)) return commit
  } catch (error) {
    if (error === githubLimit) throw Error('GitHub 暂时限制访问，请稍后重试。')
    throw Error('无法核对 GitHub 上的 v' + version + '，请检查网络和发布状态。')
  }
  throw Error('GitHub 安装包与中心签名包不一致，已停止更新。')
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
  async function source() {
    const result = await cli('list')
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
      throw Error('仅支持通过个人设备桥官方 GitHub 仓库安装的版本。')
    return { url: s.reference as string, commit: s.resolvedCommit as string }
  }
  const before = await source()
  ensureIdle(idle)
  const commit = await releaseCommit(data, version, lookup)
  const after = await source()
  if (
    before.url !== after.url ||
    before.commit !== after.commit ||
    before.commit === commit ||
    orcaHash(readRelease(currentDir)) !== hash
  )
    throw Error('Git 安装来源已变化，请重新核对。')
  ensureIdle(idle)
  // 宿主按精确提交重新安装并核对原授权。新增权限仍须本人在 Orca 手动批准。
  const result = await cli('install', before.url + '#' + commit)
  if (
    result.pluginKey !== gitKey ||
    result.version !== version ||
    result.resolvedCommit !== commit ||
    result.contentHash !== orcaHash(data) ||
    result.approval !== 'kept'
  )
    throw Error('Orca 未确认 Git 升级，请核对插件版本。')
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
  folder(profile)
  folder(currentDir)
  const version = verifyRelease(incoming)
  // 校验与暂存之间要等 CLI 应答，后续只使用已校验内容的快照。
  const data = new Map(files.map((name) => [name, Buffer.from(incoming.get(name)!)]))
  const previous = readRelease(currentDir)
  const installed = verifyRelease(previous)
  if (!newer(version, installed)) throw Error('只支持安装严格高于当前版本的签名包。')
  const plugins = join(profile, 'plugins')
  const hash = basename(currentDir)
  if (/^[a-f0-9]{64}$/.test(hash) && relative(join(plugins, gitKey, hash), currentDir) === '') {
    if (orcaHash(previous) !== hash) throw Error('Git 安装副本与记录不符。')
    return installGit(currentDir, hash, installed, version, data, idle, cli, lookup)
  }
  if (!/^[a-f0-9]{64}$/.test(hash) || relative(join(plugins, key, hash), currentDir) !== '')
    throw Error('只支持 Orca 已安装的个人设备桥，开发目录无法自动更新。')
  async function sourcePath() {
    const result = await cli('list')
    const entries = Array.isArray(result.plugins)
      ? result.plugins.filter((p) => p?.pluginKey === key)
      : []
    const p = entries.length === 1 ? entries[0] : undefined
    const source = p?.source
    if (
      p?.version !== installed ||
      (p.status !== 'running' && p.status !== 'idle') ||
      source?.kind !== 'local-path' ||
      source.contentHash !== hash ||
      typeof source.reference !== 'string'
    )
      throw Error('插件版本或安装来源不符，请从本机文件夹安装个人设备桥。')
    return source.reference as string
  }
  const source = await sourcePath()
  function checkOriginal() {
    try {
      if (contains(plugins, source) || contains(source, plugins)) throw Error()
      checkCopy(source, previous)
    } catch {
      throw Error(
        '原安装来源缺失、已更改或存在链接。请运行 orca plugin list --environment local --json，按 source.reference 恢复当前版本原包的 device-bridge 文件夹。'
      )
    }
  }
  checkOriginal()
  ensureIdle(idle)
  const transaction = mkdtempSync(join(dirname(source), '.orca-device-bridge-'))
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
        if (attempt >= 6) throw Error('安装目录持续被占用，请稍后重试。')
        await delay(30 * 2 ** attempt)
      }
    }
  }
  let moved = false
  let swapped = false
  try {
    mkdirSync(stage, { mode: 0o700 })
    for (const name of files) {
      const path = join(stage, name)
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, data.get(name)!, { flag: 'wx', mode: 0o600 })
    }
    checkCopy(stage, data)
    if ((await sourcePath()) !== source) throw Error('安装来源已变更，请稍后重试。')
    await move(source, backup, previous, true)
    moved = true
    checkCopy(backup, previous)
    await move(stage, source, data, true)
    swapped = true
    checkCopy(source, data)
    ensureIdle(idle)
    const result = await cli('update')
    if (result.pluginKey !== key || result.version !== version || result.status !== 'updated')
      throw Error('Orca 未确认升级，请核对插件版本。')
  } catch (error) {
    // 中途如有外部写入，保留两份数据，绝不覆盖后来出现的文件。
    if (moved) {
      try {
        checkCopy(backup, previous)
        if (swapped) {
          await move(source, stage, data)
        }
        await move(backup, source, previous)
      } catch {
        throw fault('UPDATE_ROLLBACK')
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
    throw error
  }
}

export async function installUpdate(
  data: Package,
  currentDir: string,
  idle: () => boolean
): Promise<void> {
  const profile = process.env.ORCA_USER_DATA_PATH
  if (!profile) throw Error('未取得本机 Orca 配置目录，无法自动更新。')
  await install(data, currentDir, idle, profile, localCli(profile))
}
