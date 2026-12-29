import { providerIds } from '../src/protocol.ts'
import { orcaControl } from './orca-control.ts'
// Linux / Unix 个人服务器入口。只在交互终端展示邀请及验证码，服务模式只接受此前批准的设备。
// 手工验收：--check 不监听；新目录权限应为 0700、文件为 0600。换成符号链接或放宽权限后必须拒绝启动。
// 回环配对时先拒绝一次再核对批准。停止重启应能续连，撤销后再次续连应失败。
import { constants as flags, type Stats } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { Hub, type SecretStore } from '../src/core/transport.ts'
import { listenAddresses, privateInterfaces, probeCodex, probeBinary } from '../src/core/platform.ts'
import { CliManager } from '../src/cli/manager.ts'
import { selectedCli } from '../src/cli/active.ts'
import { versions } from '../src/cli/versions.ts'
import { builtin } from '../src/cli/packages.ts'
import { runtimeDirectory, verifyTree } from '../src/core/runtime.ts'
import type { CliId, Provider } from '../src/protocol.ts'
import { provider } from '../src/core/access.ts'
import { serveConnection } from '../src/core/center.ts'
import { Diagnostics, sanitize } from '../src/core/diagnostics.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { Threads } from '../src/core/threads.ts'
import { Usage } from '../src/core/usage.ts'
import { USAGE_HELP, usageCommand } from './headless-usage.ts'

const HELP = [
  '管理已安装在无头 Orca 中的插件  node headless.mjs orca --help（Windows、Linux、macOS）',
  '',
  '个人设备桥 · 无界面中心（仅限本人使用）',
  '用法  node headless.mjs --address <本机私网 IPv4|all> [--port 47681] [--dir <独立绝对目录>] [--name <设备名>] [--antigravity]',
  'all 监听全部本机私网 IPv4 和回环地址。多网卡配对请用 invite <工作机可达的IP>。',
  '--antigravity 仅用于首次迁移开启过该服务的旧中心。此后仅按设备权限提供服务。',
  '      node headless.mjs --check    仅检查系统和 Codex CLI，不监听网络、不检测账号',
  '      node headless.mjs --prepare codex|pi|node|claude|opencode    准备固定版本后退出',
  '可用环境变量 ORCA_BRIDGE_ADDRESS、ORCA_BRIDGE_PORT、ORCA_BRIDGE_DIR、ORCA_BRIDGE_NAME。',
  '默认私有目录 ~/.orca-device-bridge，建议以普通用户运行，先在同一系统用户下完成 codex login。',
  '首次在有终端的私网会话中配对。非交互模式不接受新设备。不要把端口暴露到公网。',
  '工作机默认自动更新。交互模式可通过 auto-update on|off 持久保存中心设置。',
  '数据目录保存设备密钥、授权记录和更新设置。启用用量后另存 usage/usage.sqlite。请保护数据目录和邀请。',
  'alias <编号> <备注名> 设置本地备注，省略备注名可清除\nrelay <编号> on|off 允许或禁止该设备再次分享本机授权的直连模型\n' +
    USAGE_HELP
].join('\n')
const COMMANDS =
  'listen 查看网卡和监听地址  ·  listen <IP|all> 切换本次监听  ·  invite [IP] 指定邀请地址\n' +
  'invite 生成邀请  ·  list 查看设备、插件版本和核对码  ·  auto-update on|off 切换工作机自动更新  ·  update <编号> 请求工作机空闲时更新  ·  approve <编号> <六位码> 批准  ·  deny <编号> 拒绝  ·  revoke <编号> 撤销  ·  stop 停止\naccess <编号> <' +
  providerIds.join('|') +
  '> <off|*|逗号分隔的模型ID> 设置权限，新设备默认关闭\n' +
  USAGE_HELP
const USAGE_DIR = 'usage'
const USAGE_DB = 'usage.sqlite'
const LOCK = 'bridge-session.lock'
const UPDATE_POLICY = 'bridge-auto-update'
const CLI_STORE = 'cli-environment'
const SECRET_NAMES = new Set(['bridge-host-key', 'bridge-allowed', UPDATE_POLICY, CLI_STORE])
const maxStoreSize = (name: string) => (name === CLI_STORE ? 4 * 1024 * 1024 : 65536)
class UserError extends Error {}
function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function requirePrivate(info: Stats, directory = false, maxSize = 65536) {
  if (
    info.uid !== process.getuid!() ||
    info.isSymbolicLink() ||
    (directory
      ? !info.isDirectory() || (info.mode & 0o7777) !== 0o700
      : !info.isFile() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600 || info.size > maxSize)
  ) {
    throw new UserError('设备存储权限不安全。请检查所有者、链接、目录 0700 和文件 0600。')
  }
}

async function prepareDirectory(path: string, create: boolean) {
  if (!isAbsolute(path) || path !== resolve(path) || path === dirname(path) || path === homedir()) {
    throw new UserError('请指定单独且规范的绝对目录，不能使用根目录或整个主目录。')
  }
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const info = await lstat(parent)
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (info.uid !== 0 && info.uid !== process.getuid!()) ||
      ((info.mode & 0o022) !== 0 && !(info.uid === 0 && info.mode & 0o1000))
    ) {
      throw new UserError('数据目录的上级不能经过符号链接，也不能由其他用户控制。')
    }
    if (parent === dirname(parent)) break
  }
  if (create)
    await mkdir(path, { mode: 0o700 }).catch((error) => {
      if (error.code !== 'EEXIST') throw error
    })
  requirePrivate(await lstat(path), true)
  for (const name of await readdir(path)) {
    if (name === LOCK)
      throw new UserError('该目录已有运行锁。请确认旧实例已退出后再处理 bridge-session.lock。')
    if (name === USAGE_DIR) {
      const folder = join(path, name)
      requirePrivate(await lstat(folder), true)
      const files = await readdir(folder)
      if (files.length && !files.includes(USAGE_DB)) throw new UserError('缺少用量主数据库。')
      for (const file of files) {
        if (
          !['', '-journal', '-wal', '-shm'].some((ext) => file === USAGE_DB + ext) &&
          !/^threads\.json(\.\d+\.tmp)?$/.test(file) &&
          !/^diagnostics\.jsonl(\.tmp)?$/.test(file)
        )
          throw new UserError('用量目录中包含未知文件。')
        requirePrivate(await lstat(join(folder, file)), false, Infinity)
      }
      continue
    }
    if (!SECRET_NAMES.has(name)) throw new UserError('请使用空目录，或仅含本程序数据的目录。')
    requirePrivate(await lstat(join(path, name)), false, maxStoreSize(name))
  }
}

function directoryStore(dir: string): SecretStore {
  async function locate(name: string) {
    if (!SECRET_NAMES.has(name)) throw new Error('未知设备存储键')
    requirePrivate(await lstat(dir), true)
    const path = join(dir, name)
    try {
      requirePrivate(await lstat(path), false, maxStoreSize(name))
    } catch (error) {
      if (!missing(error)) throw error
    }
    return path
  }
  return {
    async get(name) {
      const path = await locate(name)
      try {
        const file = await open(path, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK)
        try {
          requirePrivate(await file.stat(), false, maxStoreSize(name))
          return await file.readFile('utf8')
        } finally {
          await file.close()
        }
      } catch (error) {
        if (missing(error)) return null
        throw error
      }
    },
    async set(name, value) {
      const path = await locate(name)
      const temp = path + '.' + randomBytes(12).toString('hex')
      const file = await open(
        temp,
        flags.O_CREAT | flags.O_WRONLY | flags.O_EXCL | flags.O_NOFOLLOW,
        0o600
      )
      try {
        try {
          await file.writeFile(value, 'utf8')
          await file.sync()
        } finally {
          await file.close()
        }
        await rename(temp, path)
        const folder = await open(dir, flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW)
        try {
          await folder.sync()
        } finally {
          await folder.close()
        }
      } finally {
        await unlink(temp).catch(() => {})
      }
    },
    async delete(name) {
      await unlink(await locate(name)).catch((error) => {
        if (!missing(error)) throw error
      })
    }
  }
}

function list(hub: Hub) {
  console.log('工作机自动更新', hub.autoUpdateEnabled ? '开启' : '关闭')
  if (!hub.pending().length && !hub.devices().length) console.log('暂无设备。')
  for (const row of hub.pending())
    console.log('待确认', row.id.slice(0, 12), row.name, '核对码', row.code)
  for (const row of hub.devices()) {
    const u = row.update
    const status =
      u &&
      {
        current: '已是最新',
        available: '可更新至 ' + u.target,
        disabled: '旧版工作机，请先手动升级',
        requesting: '已请求更新',
        waiting: '等待空闲',
        downloading: '下载中 ' + u.percent + '%',
        installing: row.online ? '正在安装' : '等待重连',
        error: u.failure
          ? [u.failure.message, u.failure.code, u.failure.ref].filter(Boolean).join(' · ')
          : '更新失败，可重试',
        unavailable: '中心暂无可用更新包',
        newer: '高于中心版本',
        offline: '上次上报'
      }[u.phase]
    console.log(
      row.online ? '在线' : '离线',
      row.id.slice(0, 12),
      row.alias ? row.alias + '（' + row.name + '）' : row.name,
      row.canRelay ? '允许二次分享' : '',
      u
        ? '插件 ' + u.version + ' · ' + status + (u.managed === false ? '（旧版）' : '')
        : '未上报插件版本',
      JSON.stringify(row.access)
    )
  }
}

async function command(hub: Hub, store: SecretStore, usage: Usage, line: string) {
  const words = line.trim().split(/\s+/u)
  const [verb, prefix, code, extra, surplus] = words
  if (verb === 'usage' || verb === 'limit') return console.log(usageCommand(usage, hub.devices(), words))
  if (!verb || verb === 'help') return console.log(COMMANDS)
  if (verb === 'list') return list(hub)
  if ((verb === 'alias' || verb === 'relay') && /^[a-f0-9]{12}$/i.test(prefix ?? '')) {
    const rows = hub.devices().filter((d) => d.id.startsWith(prefix.toLowerCase()))
    if (rows.length !== 1) return console.log('请用 list 核对设备编号。')
    if (verb === 'alias') await hub.renameDevice(rows[0].id, words.slice(2).join(' '))
    else if (!extra && (code === 'on' || code === 'off')) await hub.setRelay(rows[0].id, code === 'on')
    else return console.log(COMMANDS)
    return list(hub)
  }
  if (verb === 'listen' && !code) {
    const rows = privateInterfaces()
    if (prefix)
      await hub.listen(
        listenAddresses(
          prefix,
          rows.map((row) => row.address)
        )
      )
    for (const row of rows)
      console.log(hub.listening.includes(row.address) ? '监听中' : '可用', row.name, row.address)
    return
  }
  if (verb === 'invite' && !code) {
    if (
      prefix
        ? !hub.listening.includes(prefix)
        : hub.listening.filter((a) => a !== '127.0.0.1').length > 1
    )
      return console.log('请用 listen 查看监听地址，再用 invite <IP> 指定工作机可达的地址。')
    const invite = hub.invite(prefix)
    console.log('一次性邀请，5 分钟内有效。仅发送给自己的工作机。')
    console.log(invite.invitation)
    return
  }
  if (verb === 'auto-update' && (prefix === 'on' || prefix === 'off') && !code) {
    await store.set(UPDATE_POLICY, prefix)
    hub.setAutoUpdate(prefix === 'on')
    return list(hub)
  }
  if (verb === 'update' && /^[a-f0-9]{12}$/i.test(prefix ?? '') && !code) {
    const rows = hub.devices().filter((d) => d.id.startsWith(prefix.toLowerCase()))
    if (rows.length !== 1) return console.log('请用 list 核对设备编号。')
    const row = rows[0]
    const u = row.update
    if (!row.online || !u?.canUpdate) return console.log('当前无法更新，请用 list 查看设备状态。')
    hub.updateDevice(row.id, u.version, u.target)
    return console.log('已请求工作机空闲时更新至 ' + u.target + '，请用 list 核对重连后的版本。')
  }
  if (verb === 'access' && /^[a-f0-9]{12}$/i.test(prefix ?? '') && extra && !surplus && provider(code)) {
    const rows = hub.devices().filter((d) => d.id.startsWith(prefix.toLowerCase()))
    if (rows.length !== 1) return console.log('请用 list 核对设备编号。')
    await hub.setAccess(rows[0].id, code, extra === 'off' ? [] : extra === '*' ? '*' : extra.split(','))
    return list(hub)
  }
  if (!/^(approve|deny|revoke)$/.test(verb) || !/^[a-f0-9]{12}$/i.test(prefix ?? '') || extra) {
    return console.log(COMMANDS)
  }
  const results = (verb === 'revoke' ? hub.devices() : hub.pending()).filter((d) =>
    d.id.startsWith(prefix.toLowerCase())
  )
  if (results.length !== 1) return console.log('设备编号无效，请用 list 核对。')
  const device = results[0]
  if (verb === 'approve' && (!code || !('code' in device) || device.code !== code)) {
    return console.log('核对码不匹配，未授权。')
  }
  if (verb === 'revoke') await hub.revoke(device.id)
  else await hub.decide(device.id, verb === 'approve')
  console.log(verb === 'approve' ? '已批准。' : verb === 'deny' ? '已拒绝。' : '已撤销并断开。')
}

async function main() {
  if (process.argv[2] === 'orca') return orcaControl(process.argv.slice(3))
  const { values } = parseArgs({
    options: {
      address: { type: 'string' },
      port: { type: 'string' },
      dir: { type: 'string' },
      name: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      antigravity: { type: 'boolean' },
      prepare: { type: 'string' },
      check: { type: 'boolean' }
    }
  })
  if (values.help) return console.log(HELP)
  if (process.platform === 'win32' || !process.getuid)
    throw new UserError('无界面中心仅支持 Linux / Unix，Windows 请使用 Orca 插件。')
  if (process.getuid() === 0) throw new UserError('请使用普通系统用户运行，避免给助手提供管理员权限。')
  const address = values.address ?? process.env.ORCA_BRIDGE_ADDRESS
  const port = Number(values.port ?? process.env.ORCA_BRIDGE_PORT ?? '47681')
  const dir = values.dir ?? process.env.ORCA_BRIDGE_DIR ?? join(homedir(), '.orca-device-bridge')
  const name = values.name ?? process.env.ORCA_BRIDGE_NAME ?? '个人服务器'
  if (values.check) {
    await probeCodex()
      .catch(async () => {
        const r = builtin('codex')
        if (!r) throw new UserError('不支持此平台。')
        const root = join(runtimeDirectory(), r.version + '-' + r.platform)
        await verifyTree(root, r, new AbortController().signal)
        await probeBinary(join(root, 'bin', 'codex'))
      })
      .catch(() => {
        throw new UserError('未找到可用的 Codex，可运行 --prepare codex。其他服务可独立启动。')
      })
    return console.log('环境检查通过，尚未连接或校验订阅。')
  }
  if (values.prepare !== undefined) {
    const id = values.prepare as CliId
    if (!Object.hasOwn(versions, id) || !builtin(id))
      throw new UserError('该服务需要通过官方渠道手动安装。')
    const manager = new CliManager({
      load: async () => null,
      save: async () => {},
      notify: () => {},
      busy: () => false
    })
    try {
      await manager.ensure(id)
      return console.log(id, versions[id], '运行环境已就绪，尚未检查登录。')
    } catch {
      throw new UserError('固定版本准备失败，请检查网络、磁盘空间和系统架构。')
    } finally {
      await manager.close()
    }
  }
  if (!address || !Number.isInteger(port) || port < 1024 || port > 65535) throw new UserError(HELP)
  let targets: string[]
  try {
    targets = listenAddresses(address)
  } catch {
    throw new UserError(HELP)
  }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)
  await prepareDirectory(dir, interactive)
  const store = directoryStore(dir)
  if (!interactive && (!(await store.get('bridge-host-key')) || !(await store.get('bridge-allowed')))) {
    throw new UserError('请先在交互终端中启动并批准自己的设备。')
  }
  const lock = join(dir, LOCK)
  const guard = await open(lock, 'wx', 0o600)
  const usage = new Usage(join(dir, USAGE_DIR, USAGE_DB))
  const diagnostics = new Diagnostics(
    new DiagnosticStore(join(dir, USAGE_DIR, 'diagnostics.jsonl'), sanitize)
  )
  if (usage.recovered) diagnostics.begin('center', 'start').fail('INTERRUPTED', { stoppedBy: 'unknown' })
  // 各工作机的 Codex 会话归属，重启后仍能恢复。
  const threads = new Threads(join(dir, USAGE_DIR, 'threads.json'))
  let seen = new Set<string>()
  const cliSessions = new Set<string>()
  const cli = new CliManager({
    busy: () => cliSessions.size > 0,
    notify: () => {},
    load: async () => JSON.parse((await store.get(CLI_STORE)) ?? 'null'),
    save: (s) => store.set(CLI_STORE, JSON.stringify(s))
  })
  const ensureCli = async (agent: Provider) => {
    if (agent !== 'gemini' && agent !== 'kimi' && builtin(agent)) await cli.ensure(agent)
  }
  const hub = new Hub(
    store,
    () => {
      if (!interactive) return
      const pending = hub.pending()
      for (const d of pending)
        if (!seen.has(d.id)) {
          console.log(
            '\n待确认',
            d.id.slice(0, 12),
            d.name,
            '核对码',
            d.code,
            '，请在工作机上核对后再批准。'
          )
        }
      seen = new Set(pending.map((d) => d.id))
    },
    (link) =>
      serveConnection(link, {
        cliSessions,
        ensureCli,
        get binary() {
          return selectedCli('codex')?.binary ?? ''
        },
        diagnostics,
        usage,
        threads,
        pluginDir: join(dirname(fileURLToPath(import.meta.url)), 'device-bridge')
      })
  )
  const stopped = new AbortController()
  const stop = () => stopped.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.once('SIGHUP', stop)
  try {
    await guard.writeFile(String(process.pid))
    await cli.init()
    if (usage.view([]).error) throw new UserError('无法打开用量记录，请检查数据目录和 Node.js 版本。')
    const policy = await store.get(UPDATE_POLICY)
    if (policy !== null && policy !== 'on' && policy !== 'off')
      throw new UserError('自动更新设置损坏，请检查私有目录。')
    hub.setAutoUpdate(policy !== 'off')
    await hub.start(targets, port, name, values.antigravity === true)
    console.log('个人设备桥中心已启动，仅限本人设备。')
    if (stopped.signal.aborted) return
    if (!interactive) {
      await new Promise<void>((resolve) =>
        stopped.signal.addEventListener('abort', () => resolve(), { once: true })
      )
      return
    }
    console.log(COMMANDS)
    const input = createInterface({
      input: process.stdin,
      output: process.stdout,
      historySize: 0,
      signal: stopped.signal
    })
    input.once('SIGINT', stop)
    input.prompt()
    for await (const line of input) {
      if (line.trim() === 'stop' || line.trim() === 'exit') break
      await command(hub, store, usage, line).catch(() =>
        console.error('未完成操作，请检查设备状态和存储权限。')
      )
      input.prompt()
    }
  } finally {
    try {
      await hub.stop()
      await cli.close()
    } finally {
      usage.close()
      await diagnostics.close().catch(() => {})
    }
    await guard.close()
    await unlink(lock)
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    process.removeListener('SIGHUP', stop)
  }
}

main().catch((error) => {
  console.error(
    error instanceof UserError
      ? error.message
      : '中心启动或运行失败。请检查参数、私有目录权限和端口占用。'
  )
  process.exitCode = 1
})
