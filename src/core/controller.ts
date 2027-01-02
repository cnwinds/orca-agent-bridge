import { emptyTrust, trusted, withTrust, type Trust } from './trust.ts'
import { installedVersion, UpdateClient, UpdateQueue, type Install } from '../update/channel.ts'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type {
  Action,
  State,
  NativeCommand,
  NativeCommands,
  ProfileAgent,
  Provider
} from '../protocol.ts'
import { initialState } from '../protocol.ts'
import { listenAddresses, privateInterfaces, usableRoot } from './platform.ts'
import { connect, Hub, invitationPin, type SecretStore } from './transport.ts'
import { provider, grant } from './access.ts'
import { serveConnection, hostCatalog, codexCatalog, catalogFailure, type Runtime } from './center.ts'
import { Maintenance } from './maintenance.ts'
import { Usage } from './usage.ts'
import { copySummary, diagnosticSummary } from './diagnostic-copy.ts'
import { Diagnostics, Fault, sanitize } from './diagnostics.ts'
import { RuntimeError, systemCode } from './runtime-io.ts'
import { DiagnosticStore } from './diagnostic-store.ts'
import { dirname, join } from 'node:path'
import { CodexPool, type AccountReader } from './codex-pool.ts'
import type { PoolChoice } from './account-pool.ts'
import { ProfilePool, type ProfileReader } from './profile-pool.ts'
import { Peer, type SavedCenter } from './peer.ts'
import { RelayDirectory } from './relay.ts'
import { isRelay } from './models.ts'
import type { NativeEvent, NativeWindow } from '../native/types.ts'
import { nativeCatalogs, type Windows } from './native-catalog.ts'
import { Threads } from './threads.ts'
import { ChatFiles } from '../native/chat-files.ts'
import { NativeLease } from '../native/lease.ts'
import { installNative, type NativeInstall, type Installed } from '../native/install.ts'
import { CenterClient } from './client.ts'
import { Sessions, type Workspace } from './sessions.ts'
import type { CommandSettings } from '../native/orca-commands.ts'
import { CommandBackups, keepCommand, syncCommands } from '../native/command-setup.ts'
import type { PrepareRuntime, PreparedRuntime } from './runtime.ts'
import { CliManager, type Environment } from '../cli/manager.ts'
import { selectedCli } from '../cli/active.ts'
import { atomicWrite } from '../native/install.ts'
import { combinedDirectory, levelOf } from '../native/hosted.ts'

const profileAgents = ['cursor', 'pi'] as const
type LocalWorkspace = State['workspace']
// 目录较新时，切换项目不必重新读取。
const freshCatalog = 60000
type Prefs = {
  centers?: SavedCenter[]
  selected?: string
  alias?: string
  name: string
  address: string
  port: number
  auto: boolean
  host: string
  autoStart: boolean
  autoUpdate?: boolean
  codexPool?: PoolChoice
  profilePools?: Partial<Record<ProfileAgent, PoolChoice>>
  nativeInstalled?: boolean
  // 本机记录已清除，中心保存的部分还没有删除。
  forgetChats?: boolean
  trust?: Trust
  antigravity?: boolean
}
export type Services = {
  cli?: Omit<Environment, 'busy' | 'notify'>
  usageFile?: string
  // 中心为各工作机保存的 Codex 会话的归属。
  threadsFile?: string
  readAccounts?: AccountReader
  profiles?: Partial<Record<ProfileAgent, ProfileReader>>
  prepare?: PrepareRuntime
  installUpdate?: Install
  updateSource?: (dir: string) => Promise<'git' | 'folder'>
  nativeInstall?: NativeInstall
  commandSettings?: (timeoutMs?: number) => CommandSettings
  isDisabled?: () => Promise<boolean>
  secrets: SecretStore
  getPrefs: () => Promise<Partial<Prefs>>
  save: (prefs: Prefs) => Promise<void>
  focus: () => Promise<LocalWorkspace>
  // 本机 Orca 中的全部项目，用于确认 Pi Chat 窗口所在的项目。
  projects: () => Promise<Workspace[]>
  notify: (state: State) => void
}
function friendly(e: unknown) {
  if (e instanceof Fault || e instanceof RuntimeError) return e.message
  const code = systemCode(e)
  if (code) return '操作未完成，系统返回 ' + code + '。'
  return e instanceof Error &&
    !('code' in e) &&
    /[\u4e00-\u9fff]/.test(e.message) &&
    !/[\r\n\\]|(?:^|\s)\/\S|:\/\/|[?&]\w+=/.test(e.message)
    ? e.message.slice(0, 480)
    : '操作未完成，请查看本机诊断记录。'
}
function label(s: unknown) {
  if (
    typeof s !== 'string' ||
    !s.trim() ||
    s.trim().length > 40 ||
    /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(s)
  )
    throw Error('请输入 1 到 40 个可见字符作为名称。')
  return s.trim()
}
export class Controller {
  private cli?: CliManager
  private s = initialState()
  private svc: Services
  private cfg: Runtime
  private usage: Usage
  private diagnostics: Diagnostics
  private hub: Hub
  private peers: Peer[] = []
  private chosen?: Peer
  private relay = new RelayDirectory()
  private lease?: NativeLease
  private syncing: Promise<void> = Promise.resolve()
  private changing = new Map<string, string>()
  private accessTicket = 0
  private installed?: Installed
  private chats?: ChatFiles
  private closed = false
  private seq = 0
  private timer?: NodeJS.Timeout
  private queue = Promise.resolve()
  private preparing?: Promise<void>
  private shutdownSignal = new AbortController()
  private restore: Partial<Prefs> = {}
  private saveQueue = Promise.resolve()
  private readonly updateQueue = new UpdateQueue()
  private readonly maintenance: Maintenance
  private readonly noUpdate = this.s.updates
  private configuring = false
  private commands: CommandBackups
  // 仅供尚未迁移的旧设备首次启动中心时恢复实际权限。
  private legacyAgy = false
  constructor(cfg: Runtime, svc: Services) {
    this.svc = svc
    this.commands = new CommandBackups(svc.secrets)
    this.cfg = cfg
    this.maintenance = cfg.maintenance ??= new Maintenance()
    if (svc.cli) {
      cfg.cliSessions = new Set()
      this.cli = new CliManager({
        ...svc.cli,
        busy: () =>
          !!cfg.cliSessions?.size ||
          this.peers.some((p) => !!p.sessions?.size) ||
          this.s.updates.status === 'installing',
        notify: () => this.cliChanged(),
        failed: (row, details) => {
          if (this.closed) return
          this.diagnostics
            .begin(
              row.id === 'codex' && (!this.s.host.running || this.peers.some((p) => p.link))
                ? 'work'
                : 'center',
              'runtime',
              {
                ...(row.id !== 'node' && { agent: row.id }),
                target: row.version
              }
            )
            .fail('RUNTIME_FAILED', details)
        }
      })
      this.s.cli = this.cli.view
      cfg.ensureCli = async (agent) => {
        if (agent === 'gemini' || agent === 'kimi') return
        // 由原适配器检查外部服务，保留工具预检失败后的文本通道。
        if (!['codex', 'pi', 'opencode', 'claude'].includes(agent)) return
        await this.cli!.ensure(agent)
      }
    }
    cfg.relay = this.relay
    const file =
      svc.usageFile && svc.usageFile !== ':memory:'
        ? join(dirname(svc.usageFile), 'diagnostics.jsonl')
        : undefined
    this.diagnostics = cfg.diagnostics ??= new Diagnostics(new DiagnosticStore(file, sanitize))
    this.usage = cfg.usage ??= new Usage(svc.usageFile, () => this.update())
    if (this.usage.recovered)
      this.diagnostics.begin('center', 'start').fail('INTERRUPTED', { stoppedBy: 'unknown' })
    cfg.threads ??= new Threads(svc.threadsFile)
    if (svc.readAccounts) {
      cfg.codexPool = new CodexPool(
        svc.readAccounts,
        (row, signal) => codexCatalog(cfg, signal, row),
        () => this.update(),
        this.shutdownSignal.signal
      )
    }
    for (const id of profileAgents) {
      const read = svc.profiles?.[id]
      if (!read) continue
      cfg.profilePools ??= {}
      cfg.profilePools[id] = new ProfilePool(id, read, () => this.update(), this.shutdownSignal.signal)
    }
    this.hub = new Hub(
      svc.secrets,
      () => this.update(),
      (link) => serveConnection(link, cfg)
    )
  }
  async init(version: string) {
    this.s.version = version
    this.s.updates.current = installedVersion(this.cfg.pluginDir)
    const old = await this.svc.getPrefs().catch(() => ({}) as Partial<Prefs>)
    // 旧版本的执行授权按窗口区分，合并到 Pi Chat 后不再沿用，需要重新确认。
    this.legacyAgy = old.antigravity === true
    this.cfg.codexPool?.configure(old.codexPool)
    for (const id of profileAgents) this.cfg.profilePools?.[id]?.configure(old.profilePools?.[id])
    this.s.host.autoUpdate = old.autoUpdate !== false
    this.hub.setAutoUpdate(this.s.host.autoUpdate)
    this.s.name = old.name || hostname().slice(0, 40) || '本机'
    this.scanInterfaces()
    this.s.host.address =
      old.address === 'all' || this.s.host.addresses.includes(old.address || '')
        ? old.address!
        : this.s.host.addresses[0] || ''
    this.s.host.port = old.port || 47681
    const saved = Array.isArray(old.centers) ? old.centers : []
    const primary = {
      id: 'primary',
      host: old.host,
      alias: old.alias,
      trust: old.trust,
      auto: old.auto,
      forgetChats: old.forgetChats
    }
    for (const entry of [primary, ...saved.slice(0, 15)]) {
      if (
        !entry ||
        (entry !== primary && !/^[a-f0-9-]{36}$/.test(entry.id)) ||
        this.peers.some((p) => p.id === entry.id)
      )
        continue
      const peer = new Peer(this.svc.secrets, entry)
      try {
        if (await peer.load()) this.peers.push(peer)
      } catch (e) {
        this.s.error = friendly(e)
      }
    }
    this.choose(this.peers.find((p) => p.id === old.selected) ?? this.peers[0])
    try {
      if (this.svc.commandSettings) {
        const commands = await this.commands.load(this.svc.commandSettings)
        if (Object.keys(commands).length) this.s.nativeCommands = commands
      }
    } catch (e) {
      this.s.error = friendly(e)
    }
    await this.focus()
    if (this.closed) return
    this.restore = old
    if (this.cli) {
      await this.cli.init()
      await this.restoreConnections()
      this.cliChanged()
    } else if (this.cfg.binary) {
      await this.ready({ binary: this.cfg.binary, version, source: 'system' })
    } else this.prepare()
  }
  private prepare() {
    if (this.closed || this.preparing || this.cfg.binary) return
    const run = this.svc.prepare
    if (!run) throw Error('执行器准备服务不可用。')
    this.s.runtime = {
      status: 'checking',
      source: '',
      received: 0,
      total: 0,
      message: '正在检查本机 Codex。'
    }
    this.update()
    this.preparing = Promise.resolve()
      .then(() =>
        run(this.shutdownSignal.signal, (status) => {
          if (this.closed) return
          this.s.runtime = status
          this.update()
        })
      )
      .then((info) => this.ready(info))
      .catch((e) => {
        if (this.closed) return
        this.s.runtime = { status: 'error', source: '', received: 0, total: 0, message: friendly(e) }
        this.diagnostics
          .begin('work', 'runtime', { agent: 'codex' })
          .fail('RUNTIME_FAILED', e instanceof RuntimeError ? e.details : { systemCode: systemCode(e) })
        this.update()
      })
      .finally(() => {
        this.preparing = undefined
      })
  }
  private async ready(info: PreparedRuntime) {
    if (this.closed) return
    this.cfg.binary = info.binary
    this.s.version = info.version
    this.s.runtime = { status: 'ready', source: info.source, received: 0, total: 0, message: '' }
    await this.restoreConnections()
  }
  private cliChanged() {
    if (this.closed || !this.cli) return
    const row = this.cli.view.items.find((v) => v.id === 'codex')!
    const status = row.status === 'pending' ? 'checking' : row.status === 'login' ? 'ready' : row.status
    this.s.runtime = {
      status,
      source: row.source ?? '',
      received: row.received ?? 0,
      total: row.total ?? 0,
      message: row.message
    }
    if (status === 'ready') {
      try {
        const value = selectedCli('codex')
        if (
          value &&
          (this.cfg.binary !== value.binary || this.s.version !== 'codex-cli ' + value.version)
        ) {
          this.cfg.binary = value.binary
          this.s.version = 'codex-cli ' + value.version
          if (this.installed)
            atomicWrite(
              join(this.installed.directory, 'local.json'),
              JSON.stringify({ binary: value.binary })
            )
        }
      } catch {
        this.s.error = '本机执行器已变化，请在运行环境中检查修复。'
      }
    } else if (status === 'error' || status === 'idle') this.cfg.binary = ''
    this.update()
  }
  private async restoreConnections() {
    const old = this.restore
    if (old.nativeInstalled === true) {
      try {
        const { command } = this.install()
        // 旧版本接管过的其他智能体窗口恢复为本机使用，不必等中心上线。
        const before = this.s.nativeCommands
        if (before && this.svc.commandSettings && Object.keys(before).some((id) => id !== 'pi'))
          this.s.nativeCommands = await syncCommands(
            this.svc.commandSettings(),
            this.commands,
            command,
            before.pi ? ['pi'] : []
          )
      } catch {
        this.s.error = '启动设置未能更新，连接中心时会再次尝试。'
      }
      if (this.closed) return
    }
    if (old.autoStart === true) {
      // 单地址配置不切换网卡。只有用户明确选过全部时才重新枚举私网。
      if (old.address && old.address === this.s.host.address && old.port) {
        try {
          await this.hub.start(this.scanInterfaces(old.address), old.port, this.s.name, this.legacyAgy)
          this.legacyAgy = false
          Object.assign(this.s.host, { running: true, autoStart: true })
        } catch (e) {
          this.s.error = friendly(e)
        }
      } else this.s.error = '原监听地址已不可用。请在「作为中心」确认私网地址后重新启动。'
      this.update()
    }
    if (this.closed) return
    for (const peer of this.peers) if (peer.auto && !this.closed) this.dial(peer, null)
    this.update()
  }
  private install() {
    this.installed = installNative(this.cfg.binary, this.svc.nativeInstall)
    this.chats = new ChatFiles(this.installed.directory)
    this.s.client.chats = this.chats.count()
    return this.installed
  }
  private scanInterfaces(selection?: string) {
    const h = this.s.host
    h.interfaces = privateInterfaces()
    h.addresses = h.interfaces.map((row) => row.address)
    return selection === undefined ? h.addresses : listenAddresses(selection, h.addresses)
  }
  private save(
    options: {
      name?: string
      autoUpdate?: boolean
      change?: { agent: 'codex' | ProfileAgent; choice: PoolChoice }
      address?: string
    } = {}
  ) {
    const { autoUpdate, change, address } = options
    const { host } = this.s
    const primary = this.peers.find((p) => p.id === 'primary')
    const prefs = {
      ...(this.legacyAgy ? { antigravity: true } : {}),
      port: host.port,
      auto: primary?.auto ?? false,
      host: primary?.view.host ?? '',
      ...(primary?.view.alias && { alias: primary.view.alias }),
      ...(this.chosen && { selected: this.chosen.id }),
      autoStart: host.autoStart,
      ...(this.installed ? { nativeInstalled: true } : {}),
      ...(primary?.forgetChats ? { forgetChats: true } : {})
    }
    // 与其他偏好串行保存。只有落盘成功才把新策略发给在线设备。
    const write = this.saveQueue.then(async () => {
      const profilePools: Partial<Record<ProfileAgent, PoolChoice>> = {}
      for (const id of profileAgents) {
        const pool = this.cfg.profilePools?.[id]
        if (pool) profilePools[id] = change?.agent === id ? change.choice : pool.preferences
      }
      await this.svc.save({
        ...prefs,
        name: options.name ?? this.s.name,
        address: address ?? host.address,
        trust: primary?.trust ?? emptyTrust(),
        centers: this.peers.filter((p) => p.id !== 'primary' && p.view.saved).map((p) => p.saved()),
        autoUpdate: autoUpdate ?? host.autoUpdate,
        ...(this.cfg.codexPool && {
          codexPool: change?.agent === 'codex' ? change.choice : this.cfg.codexPool.preferences
        }),
        ...(this.cfg.profilePools && { profilePools })
      })
      if (change) {
        const pool =
          change.agent === 'codex' ? this.cfg.codexPool : this.cfg.profilePools?.[change.agent]
        pool?.configure(change.choice)
        if (host.catalog?.agent === change.agent) delete host.catalog
      }
      if (options.name !== undefined) {
        this.s.name = options.name
        this.hub.setName(options.name)
      }
      if (autoUpdate !== undefined) {
        host.autoUpdate = autoUpdate
        this.hub.setAutoUpdate(autoUpdate)
      }
    })
    this.saveQueue = write.catch(() => {})
    return write
  }
  private update() {
    if (this.closed) return
    const h = this.s.host
    const iv = this.hub.currentInvite()
    h.listening = this.hub.listening
    h.running = h.listening.length > 0
    h.inviteAddress = iv ? this.hub.inviteAddress : ''
    h.invitation = iv?.invitation || ''
    h.expires = iv?.expires || 0
    h.pending = this.hub.pending()
    h.devices = this.hub.devices()
    h.groups = this.hub.groups()
    h.usage = this.usage.view(h.devices)
    if (this.cfg.codexPool) h.codexPool = this.cfg.codexPool.snapshot()
    for (const id of profileAgents) {
      const pool = this.cfg.profilePools?.[id]
      if (pool) h.profilePools[id] = pool.snapshot()
    }
    this.s.updates =
      this.updateQueue.current ??
      this.peers.find((p) => p.link && p.state.updates.status === 'error')?.state.updates ??
      this.peers.find((p) => p.link && p.state.updates.mode !== 'off')?.state.updates ??
      this.noUpdate
    this.updateQueue.idleChanged()
    this.s.centers = this.peers.map((p) => {
      p.view.title = this.title(p)
      p.view.ready = !!this.lease && !!Object.keys(p.windows).length
      return p.view
    })
    this.s.sessions = this.peers.flatMap((p) =>
      p.state.sessions.map((view) => ({
        ...view,
        center: this.title(p),
        centerId: p.id,
        access: p.sessions?.access(view.id)?.scope
      }))
    )
    this.s.rev++
    if (!this.timer)
      this.timer = setTimeout(() => {
        this.timer = undefined
        if (!this.closed) this.svc.notify(this.snapshot())
      }, 80)
  }
  async discoverPools(): Promise<State> {
    if (!this.closed) {
      await Promise.all([
        this.cfg.codexPool?.discover(),
        ...profileAgents.map((id) => this.cfg.profilePools?.[id]?.discover())
      ])
    }
    return this.snapshot()
  }
  snapshot(): State {
    return structuredClone(this.s)
  }
  upgradeStatus() {
    const host = this.maintenance.status()
    const localBusy =
      this.closed ||
      this.configuring ||
      this.s.client.configuring ||
      !!this.cli?.busy ||
      !!this.changing.size ||
      this.s.updates.status === 'installing' ||
      !!this.s.host.pending.length ||
      !!this.s.host.invitation ||
      this.peers.some((p) => p.sessions?.working || p.view.configuring || p.attempt)
    return { ...host, localBusy: !!localBusy, version: this.s.updates.current }
  }
  upgradeGuard(op: string, owner: string) {
    if (!/^[a-f0-9]{32}$/.test(owner)) return
    const m = this.maintenance
    if (op === 'cancel') {
      if (!m.cancel(owner)) return
    } else if (op === 'begin') {
      if (this.closed || this.s.updates.status === 'installing' || !m.begin(owner)) return
    } else if (op !== 'seal' || this.upgradeStatus().localBusy || !m.seal(owner)) return
    this.updateQueue.idleChanged()
    return this.upgradeStatus()
  }
  private idleForUpdate() {
    return (
      !this.closed &&
      !this.maintenance.draining &&
      !this.s.client.configuring &&
      !this.configuring &&
      !this.cli?.busy &&
      !this.changing.size &&
      !this.peers.some((p) => p.sessions?.size || p.view.configuring || p.attempt) &&
      !this.s.host.pending.length &&
      !this.s.host.devices.some((d) => d.online) &&
      !this.s.host.invitation
    )
  }
  private findPeer(id = this.chosen?.id) {
    const peer = this.peers.find((p) => p.id === id)
    if (!peer) throw Error('请选择已配对的中心。')
    return peer
  }
  private choose(peer?: Peer) {
    const chats = this.s.client.chats
    this.chosen = peer
    this.s.client = peer?.view ?? initialState().client
    if (chats !== undefined) this.s.client.chats = chats
    this.regrant(true)
  }
  private title(p: Peer) {
    const same = this.peers.filter((other) => other.name === p.name)
    return same.length > 1 ? p.name + ' (' + (same.indexOf(p) + 1) + ')' : p.name
  }
  private retrySync(p: Peer) {
    clearTimeout(p.retrySync)
    if (this.closed || !p.link) return
    p.retrySync = setTimeout(() => this.sync(p), 30000)
    p.retrySync.unref()
  }
  // 各中心独立读取，只有修改本机 Pi 入口时串行。
  private sync(p: Peer) {
    const { center, view } = p
    const offered = view.agents
    if (this.closed || !center || !offered || p.link?.id !== p.trust.pin) return
    clearTimeout(p.retrySync)
    if (p.blocked) {
      p.deferred = true
      return
    }
    p.deferred = false
    const ticket = ++p.ticket
    const current = () => !this.closed && p.center === center && p.ticket === ticket
    view.configuring = true
    this.update()
    p.syncing = p.syncing.then(async () => {
      if (!current()) return
      try {
        if (this.s.updates.status === 'installing') return
        if (p.blocked) {
          p.deferred = true
          return
        }
        let failure: unknown
        let windows: Windows = {}
        const errors: Partial<Record<Provider, string>> = {}
        if (offered.length) {
          try {
            windows = await nativeCatalogs(center, offered, current, errors)
          } catch (e) {
            failure = e
          }
        }
        if (!current()) return
        if (Object.keys(errors).length) view.catalogErrors = errors
        else delete view.catalogErrors
        const complete = Object.keys(windows).length === offered.length
        // 这次没有读到的服务沿用旧目录，正在使用它的本机会话和中转会话不受影响。
        for (const agent of offered)
          if (!windows[agent] && p.windows[agent]) windows[agent] = p.windows[agent]
        p.catalog(windows)
        p.synced = Date.now()
        this.refreshRoutes()
        await this.publish()
        if (!current()) return
        if (failure) throw failure
        if (p.syncError && this.s.error === p.syncError) this.s.error = ''
        p.syncError = ''
        if (!complete) this.retrySync(p)
      } catch (e) {
        if (current()) {
          this.s.error = p.syncError = friendly(e)
          this.retrySync(p)
        }
      } finally {
        if (current()) {
          delete view.configuring
          this.update()
        }
      }
    })
  }
  private catalogs() {
    return this.peers.flatMap((p) =>
      p.center && Object.keys(p.windows).length
        ? [{ source: p.source, windows: p.windows, name: this.title(p), chat: p.center.chat }]
        : []
    )
  }
  // 终端列出的标识要和 Pi Chat 的实际路由一致，不能用同名模型的短名猜测中心。
  workModels() {
    if (!this.lease) return []
    const directory = combinedDirectory(this.catalogs())
    return directory.catalog.data.map((row) => {
      const route = directory.resolve(row.model)!
      return {
        centerId: this.peers.find((p) => p.source === route.source)?.id,
        agent: route.agent,
        model: row.model,
        displayName: row.displayName,
        efforts: row.supportedReasoningEfforts.flatMap((e) => levelOf(row, e.reasoningEffort) ?? [])
      }
    })
  }
  private refreshRoutes() {
    if (this.relay.refresh(this.peers, (p) => this.title(p))) {
      this.s.host.relayModels = this.relay.models()
      this.hub.refreshRelays()
    }
    // 中心暂时都不可用时窗口仍保留，恢复后可以继续发送。
    this.lease?.updateCenters(this.catalogs())
    this.regrant()
  }
  private publish() {
    const run = this.syncing.then(async () => {
      const settings = this.svc.commandSettings
      if (this.closed || !settings || this.s.updates.status === 'installing') return
      const available = this.catalogs().length > 0
      if (!this.installed && (available || this.commands.pending)) {
        this.install()
        await this.save()
      }
      const installed = this.installed
      if (!installed || this.closed) return
      if (available && !this.lease && this.catalogs().length) {
        const lease: NativeLease = new NativeLease(installed.directory, {
          windows: {},
          centers: this.catalogs(),
          launcher: installed.launcher,
          saved: (path) => {
            this.s.client.chats = this.chats?.add(path)
            this.update()
          },
          window: (cwd, event) => this.window(cwd, event),
          closed: () => {
            if (this.lease !== lease) return
            this.lease = undefined
            for (const peer of this.peers) peer.sessions?.close()
            this.regrant()
            this.update()
          }
        })
        try {
          await lease.listen()
          if (this.closed) return lease.close()
          lease.updateCenters(this.catalogs())
          this.lease = lease
          this.regrant()
        } catch (e) {
          lease.close()
          throw e
        }
      }
      this.configuring = true
      try {
        const usable = this.lease || this.s.nativeCommands?.pi === 'managed'
        const offered = this.peers.some((p) => p.view.agents?.length)
        // 临时离线期间不能悄悄回到工作机账号。
        if (!offered && this.peers.some((p) => p.auto && !p.view.agents)) return
        this.s.nativeCommands = await syncCommands(
          settings(),
          this.commands,
          installed.command,
          offered && usable ? ['pi'] : []
        )
      } finally {
        this.configuring = false
      }
    })
    this.syncing = run.catch(() => {})
    return run
  }
  private window(cwd: string, event: (e: NativeEvent) => void): NativeWindow {
    let active: NativeWindow | undefined
    return {
      extended: true,
      open: (model, agent, thread, source) => {
        const peer = this.peers.find((p) => p.source === source)
        if (!peer?.sessions || !peer.offers(agent, model)) throw Error('原中心不可用，请重新选择模型。')
        active?.stop()
        active = peer.sessions.window(cwd, event)
        return active.open(model, agent, thread)
      },
      send: (...args) => {
        if (!active) throw Error('请重新选择模型。')
        return active.send(...args)
      },
      steer: (...args) => active?.steer?.(...args) ?? Promise.resolve(false),
      access: () => active?.access?.(),
      reopen: (...args) => active?.reopen?.(...args) ?? Promise.reject(Error('会话已结束。')),
      decide: (...args) => active?.decide?.(...args) ?? Promise.reject(Error('审批已失效。')),
      sessionAccess: (...args) =>
        active?.sessionAccess?.(...args) ?? Promise.reject(Error('会话已结束。')),
      projectAccess: (...args) =>
        active?.projectAccess?.(...args) ?? Promise.reject(Error('会话已结束。')),
      cancel: () => active?.cancel(),
      stop: () => active?.stop()
    }
  }
  // 侧栏的当前项目只决定显示和权限设置，不影响其他项目中的会话。
  workspaceChanged(id: string | undefined) {
    // 先处理事件中的工作区变化，不能等异步查询结束后才撤销。终端改名也会触发同一事件。
    if (id !== this.s.workspace?.id) {
      this.s.workspace = null
      this.regrant(true)
    }
    return this.focus()
  }
  async focus(requireCurrent = false) {
    const seq = ++this.seq
    let w: LocalWorkspace = null
    try {
      const current = await this.svc.focus()
      if (current) w = { ...current, path: usableRoot(current.path) }
    } catch {
      /* 无法确定当前项目时不允许修改权限。 */
    }
    if (this.closed || this.seq !== seq) {
      if (requireCurrent) throw Error('工作区正在变化，请核对目录后重试。')
      return
    }
    const moved = this.s.workspace?.id !== w?.id || this.s.workspace?.path !== w?.path
    this.s.workspace = w
    if (moved) this.regrant(true)
    this.update()
    if (!requireCurrent)
      for (const p of this.peers)
        if (
          !p.view.configuring &&
          p.view.agents?.length &&
          !this.s.error &&
          (!this.lease || (moved && Date.now() - p.synced > freshCatalog))
        )
          this.sync(p)
  }
  private offline(p: Peer, reason = '') {
    p.release(reason || '设备已断开。')
    if (p.auto && !this.closed && p.view.saved) {
      p.retry = setTimeout(() => this.dial(p, null), p.delay)
      p.delay = Math.min(60000, p.delay * 2)
    }
    if (!p.view.saved && !this.closed) this.remove(p)
    this.refreshRoutes()
    this.update()
  }
  private remove(p: Peer) {
    this.peers = this.peers.filter((other) => other !== p)
    if (this.chosen === p) this.choose(this.peers[0])
  }
  private dial(p: Peer, invitation: string | null) {
    if (p.attempt || p.link || this.closed) throw Error('该中心已连接或正在连接。')
    clearTimeout(p.retry)
    const a = (p.attempt = new AbortController())
    const { view } = p
    Object.assign(view, { status: 'connecting', code: '' })
    this.update()
    void connect(
      p.store,
      this.s.name,
      invitation,
      (code, host) => {
        if (p.attempt !== a || this.closed) return
        Object.assign(view, { code, host, status: 'pending' })
        this.update()
      },
      a.signal
    )
      .then((link) => {
        if (this.closed || p.attempt !== a) {
          link.close()
          return
        }
        p.connected(link)
        // 配对和模型同步可先完成。工作机只需要本机执行器，不安装上游的其他 CLI。
        if (this.cli && !this.cfg.binary) void this.cli.ensure('codex').catch(() => {})
        this.s.error = ''
        // 每次已认证连接都有独立的更新策略和传输状态，共用本机安装队列。
        p.state.updates = { ...this.noUpdate }
        if (this.cfg.pluginDir && this.svc.installUpdate) {
          p.updater = new UpdateClient(
            link,
            this.cfg.pluginDir,
            this.svc.installUpdate,
            p.state.updates,
            () => p.link === link && this.idleForUpdate(),
            () => this.update(),
            this.diagnostics,
            this.updateQueue,
            this.svc.updateSource
          )
        }
        const runtime = this.cfg
        const cli = this.cli
        const state = this.s
        const center = (p.center = new CenterClient({
          link,
          diagnostics: this.diagnostics,
          state: p.state,
          get binary() {
            if (cli && !cli.available('codex')) return ''
            return runtime.binary
          },
          get runtimeError() {
            return state.runtime.status === 'error' ? state.runtime.message : undefined
          },
          updates: p.updater,
          secondaryVersion: this.noUpdate.current,
          hostRenamed: (value) => {
            if (p.link !== link || this.closed) return
            let name: string
            try {
              name = label(value)
            } catch {
              return
            }
            if (view.host === name) return
            link.name = view.host = name
            this.refreshRoutes()
            this.update()
            void this.save().catch((error) => {
              this.s.error = friendly(error)
              this.update()
            })
          },
          changed: () => {
            if (p.state.error) {
              this.s.error = p.state.error
              p.state.error = ''
            }
            this.update()
          },
          permissionsChanged: () => {
            // 首个公告可能在构造 CenterClient 时从通道缓存同步交付。
            if (p.link !== link || !p.center) return
            this.sync(p)
            if (p.forgetChats) void this.forgetAtCenter(p)
          }
        }))
        p.sessions = new Sessions({
          client: center,
          projects: () => this.svc.projects(),
          offers: (agent, model) => p.offers(agent, model),
          label: (agent, model) => p.label(agent, model),
          fullAccess: (project) => this.fullAccess(p, project),
          trust: (project, enabled, current) =>
            enabled ? this.grantProject(p, project, current) : this.revokeProject(p, project),
          title: () => this.title(p),
          changed: () => this.update(),
          settled: () => p.syncing,
          installing: () => this.s.updates.status === 'installing',
          draining: () => this.maintenance.draining,
          started: () => {
            this.s.error = ''
          },
          released: () => {
            if (p.deferred) queueMicrotask(() => this.sync(p))
            this.update()
          }
        })
        link.onClose(() => {
          if (p.link !== link) return
          center.disconnected()
          this.s.error = '与「' + this.title(p) + '」的连接已断开。该中心的会话已结束。'
          this.offline(p, this.s.error)
        })
        this.sync(p)
        if (view.agents && p.forgetChats) void this.forgetAtCenter(p)
        void this.save().catch((e) => {
          this.s.error = friendly(e)
          this.update()
        })
        this.update()
      })
      .catch((e) => {
        if (this.closed || p.attempt !== a) return
        this.diagnostics
          .begin('work', 'connect')
          .fail('CONNECT_FAILED', e instanceof Fault ? e.details : { systemCode: systemCode(e) })
        this.s.error = friendly(e)
        this.offline(p)
      })
  }
  private async disconnectManually(p: Peer, forget: boolean) {
    p.auto = false
    this.offline(p)
    await this.syncing
    if (forget) {
      await p.store.delete('pair')
      this.remove(p)
      this.refreshRoutes()
    }
    const inUse = this.peers.some((other) => other.auto || other.link || other.attempt)
    if (!inUse) this.lease?.close()
    try {
      await this.save()
    } finally {
      const open = this.svc.commandSettings
      if (inUse) {
        await this.publish()
      } else if (open && this.commands.pending && !this.closed) {
        const restored = await this.commands.onDisconnect(open)
        const before = this.s.nativeCommands
        const status: NativeCommands = restored ? {} : await this.commands.load(open)
        for (const agent of ['codex', 'antigravity', 'pi', 'cursor'] as const)
          if (before?.[agent] === 'existing') status[agent] = 'existing'
        this.s.nativeCommands = status
        if (!restored) this.s.error = '已断开，部分启动设置未能自动恢复，手动修改过的命令会保留。'
      }
    }
  }
  private active() {
    const p = this.findPeer()
    if (!p.sessions || !p.link) throw Error('请先连接中心。')
    return p
  }
  private async clearHistory() {
    if (this.peers.some((p) => p.sessions?.working)) throw Error('有任务正在进行，请等它结束或先停止。')
    for (const p of this.peers) {
      p.sessions?.reset('')
      p.forgetChats = p.view.saved
    }
    this.lease?.forget()
    const left = this.chats?.clear() ?? 0
    this.s.client.chats = left
    await this.save()
    await Promise.all(this.peers.filter((p) => p.forgetChats).map((p) => this.forgetAtCenter(p)))
    if (left) throw Error('有 ' + left + ' 份聊天记录正被占用，没有删除，请稍后再试。')
    if (this.peers.some((p) => p.forgetChats))
      throw Error('本机的聊天记录已清除。中心保存的部分会在下次连接后删除。')
  }
  private async forgetAtCenter(p: Peer) {
    const { center } = p
    if (!center || !(await center.forget()) || p.center !== center) return
    p.forgetChats = false
    await this.save().catch(() => {})
  }
  // 停用或手动断开时，未能还原的入口保留备份，由用户决定以现值为准。
  private async keepCommand(target: NativeCommand) {
    const open = this.svc.commandSettings
    if (!open) throw Error('当前环境不支持修改启动设置。')
    await this.syncing
    this.configuring = true
    this.updateQueue.idleChanged()
    try {
      await keepCommand(open(), this.commands, target)
      if (this.s.nativeCommands) delete this.s.nativeCommands[target]
    } finally {
      this.configuring = false
      this.updateQueue.idleChanged()
    }
    for (const p of this.peers) this.sync(p)
  }
  private fullAccess(p: Peer, w: Workspace) {
    return this.changing.get(p.id) !== w.id && trusted(p.trust, w, p.view.agents ?? [])
  }
  // 重新计算当前项目的接入状态。项目或权限变化后，面板上旧的权限确认不再有效。
  private regrant(renew = false) {
    const { workspace: w, native } = this.s
    const p = this.chosen
    const providers = Object.keys(p?.windows ?? {}) as Provider[]
    if (!this.lease || !p || !providers.length) {
      this.s.native = initialState().native
      return
    }
    const path = w?.path ?? ''
    const direct = providers.some((agent) => p.windows[agent]?.data.some((row) => !isRelay(row.model)))
    const fullAccess = direct && !!w && this.fullAccess(p, w)
    const keep = !renew && native.path === path && native.fullAccess === fullAccess && native.grantId
    this.s.native = {
      status: 'armed',
      providers,
      fullAccess,
      path,
      ...(w && direct && { grantId: keep || randomUUID() })
    }
  }
  private applyAccess(p: Peer, w: Workspace, enabled: boolean) {
    p.sessions?.projectAccess(w, enabled)
    this.regrant(true)
    this.update()
  }
  // 降权不等待宿主查询或偏好写入。
  private async revokeAccess(grantId?: string) {
    const p = this.active()
    // 撤回仍在核对或保存的升权，迟到的结果不会生效。
    this.accessTicket++
    const { native, workspace: w, updates } = this.s
    if (
      !w ||
      !grantId ||
      native.grantId !== grantId ||
      !native.fullAccess ||
      updates.status === 'installing'
    ) {
      if (this.changing.size) return
      throw Error('授权已变化，请核对后重试。')
    }
    await this.revokeProject(p, w)
  }
  private async revokeProject(p: Peer, w: Workspace) {
    this.accessTicket++
    p.trust = withTrust(p.trust, w)
    this.applyAccess(p, w, false)
    await this.saveRevoked()
  }
  // 磁盘上仍是旧授权，重启后会恢复，必须在侧栏留下提示。
  private async saveRevoked() {
    try {
      await this.save()
    } catch {
      this.s.error = '本次已关闭完全访问，但保存失败。重启前请重新切换一次。'
      this.update()
      throw Error(this.s.error)
    }
  }
  private async grantAccess(grantId?: string) {
    const p = this.active()
    const w = this.s.workspace
    if (!w) throw Error('授权已变化，请核对后重试。')
    const valid = () => {
      const { native, workspace } = this.s
      return (
        p === this.chosen &&
        !!grantId &&
        native.grantId === grantId &&
        !native.fullAccess &&
        workspace?.id === w.id &&
        workspace.path === w.path
      )
    }
    await this.grantProject(p, w, valid, () => this.focus(true))
  }
  // 聊天窗口和侧栏共用。窗口授权的是它自己所在的项目，与侧栏当前项目无关。
  private async grantProject(
    p: Peer,
    w: Workspace,
    valid: () => boolean,
    prepare?: () => Promise<void>
  ) {
    const { lease } = this
    // 另一项授权正在保存时不受理，也不影响它。
    if (!lease || this.changing.size || this.s.updates.status === 'installing')
      throw Error('授权已变化，请核对后重试。')
    const ticket = ++this.accessTicket
    const current = () =>
      ticket === this.accessTicket && !!p.link && lease === this.lease && !this.closed && valid()
    if (!current()) throw Error('授权已变化，请核对后重试。')
    this.changing.set(p.id, w.id)
    this.updateQueue.idleChanged()
    try {
      await prepare?.()
      if (!current()) throw Error('授权或项目已变化，请核对后重试。')
      p.trust = withTrust(p.trust, w, p.view.agents)
      const { pin } = p.trust
      try {
        await this.save()
        if (!current()) throw Error('授权或连接已变化，未开启完全访问。')
      } catch (error) {
        // 保存期间切换项目、重新配对或撤销时，不能让迟到的操作留下授权。
        if (p.trust.pin === pin) {
          p.trust = withTrust(p.trust, w)
          await this.saveRevoked()
        }
        throw error
      }
      this.changing.delete(p.id)
      this.applyAccess(p, w, true)
    } finally {
      this.changing.delete(p.id)
      this.updateQueue.idleChanged()
    }
  }
  private async sessionAccess(id: string, enabled: boolean) {
    const peer = this.peers.find((p) => p.sessions?.access(id))
    if (!peer?.sessions) throw Error('会话已结束。')
    await peer.sessions.setAccess(id, enabled)
  }
  async act(action: Action) {
    if (this.closed) return { ...this.snapshot(), error: '插件正在停止。' }
    // 手动断开先终止该中心的目录读取或会话，再排队完成命令恢复与持久化。
    if (action.type === 'disconnect' || (action.type === 'forget' && !action.offlineOnly)) {
      const p = this.peers.find((peer) => peer.id === (action.centerId ?? this.chosen?.id))
      if (p?.view.configuring) {
        p.auto = false
        this.offline(p)
      }
    }
    if (action.type === 'copyDiagnostics') {
      try {
        await copySummary(await diagnosticSummary(this.diagnostics, action.rows))
        return { ...this.snapshot(), error: '' }
      } catch {
        return { ...this.snapshot(), error: '复制失败，请刷新诊断日志后再试。' }
      }
    }
    if (action.type === 'diagnostics' || action.type === 'clearDiagnostics') {
      const state = this.snapshot()
      try {
        if (action.type === 'clearDiagnostics') await this.diagnostics.store.clear()
        const diagnostics = await this.diagnostics.query(
          action.type === 'diagnostics' ? action.query : {},
          state.host.devices
        )
        return { ...state, error: '', diagnostics }
      } catch {
        return { ...state, error: '无法读取或清空本机诊断记录，请检查存储权限。' }
      }
    }
    // 降权优先于正在等待宿主查询的动作。
    if (
      (action.type === 'setFullAccess' || action.type === 'setSessionAccess') &&
      action.fullAccess === false
    ) {
      // 并发的旧升权可能在这里等待期间被拒绝，不能把它的错误返回给撤权请求。
      let error = ''
      this.s.error = ''
      try {
        if (action.type === 'setFullAccess') await this.revokeAccess(action.grantId)
        else await this.sessionAccess(action.id, false)
      } catch (e) {
        this.s.error = error = friendly(e)
      }
      this.update()
      return { ...this.snapshot(), error }
    }
    // 升权动作可能排在其它慢查询之后。入队期间发生的撤权必须使旧确认失效。
    const granting =
      action.type === 'setSessionAccess' || (action.type === 'approve' && action.scope === 'session')
    const access = () => {
      if (action.type !== 'setSessionAccess' && action.type !== 'approve') return
      const view = this.s.sessions.find((s) =>
        action.type === 'approve' ? s.approval?.id === action.id : s.id === action.id
      )
      return view && this.peers.find((p) => p.id === view.centerId)?.sessions?.access(view.id)
    }
    const before = granting ? access() : undefined
    const doOne = this.queue.then(async () => {
      if (this.closed) throw Error('插件正在停止。')
      this.s.error = ''
      // 查询开始前计时，避免慢查询失败后才创建记录而显示耗时为零。
      const catalog = action.type === 'hostModels'
      const agent =
        catalog || action.type === 'loadProfiles' || action.type === 'setProfilePool'
          ? action.agent
          : action.type === 'loadCodexAccounts' || action.type === 'setCodexPool'
            ? 'codex'
            : undefined
      const query =
        agent && this.diagnostics.begin('center', catalog ? 'catalog' : 'settings', { agent })
      try {
        if (granting) {
          const now = access()
          if (
            !before ||
            before.scope !== 'ask' ||
            !now ||
            now.id !== before.id ||
            now.revision !== before.revision ||
            now.scope !== before.scope
          )
            throw Error('授权已变化，请核对后重试。')
        }
        await this.perform(action)
      } catch (e) {
        if (catalog) this.cli?.catalogResult(action.agent, e)
        const side = [
          'setFullAccess',
          'setSessionAccess',
          'keepCommand',
          'clearHistory',
          'pair',
          'forget',
          'disconnect',
          'reconnect',
          'retryRuntime',
          'approve',
          'cancel'
        ].includes(action.type)
          ? 'work'
          : 'center'
        const device =
          'id' in action &&
          ['setAccess', 'setDeviceGroup', 'setDeviceLimit', 'updateDevice', 'revoke'].includes(
            action.type
          )
            ? action.id
            : undefined
        const trace =
          query ??
          this.diagnostics.begin(
            side,
            action.type === 'updateDevice' ? 'update' : 'settings',
            {},
            device
          )
        trace.fail(
          catalog
            ? catalogFailure(e)
            : action.type === 'updateDevice'
              ? 'DEVICE_UPDATE_REQUEST_FAILED'
              : e instanceof Fault
                ? e.code
                : 'SETTINGS_FAILED',
          e instanceof Fault ? e.details : {}
        )
        this.s.error = friendly(e)
      }
      this.update()
    })
    this.queue = doOne.catch(() => {})
    await doOne
    return this.snapshot()
  }
  private async perform(a: Action) {
    const h = this.s.host
    if (
      (this.s.updates.status === 'installing' || this.maintenance.draining) &&
      [
        'startHost',
        'listenHost',
        'invite',
        'keepCommand',
        'setUsage',
        'setDeviceLimit',
        'setName',
        'setAutoUpdate',
        'setCodexPool',
        'setProfilePool'
      ].includes(a.type)
    )
      throw Error('更新安装中，请等待插件重载。')
    switch (a.type) {
      case 'cliAction':
      case 'cliPolicy':
      case 'cliRefresh':
        if (!this.cli) throw Error('当前宿主未提供运行环境管理。')
        await this.cli.act(a)
        break
      case 'renameDevice':
        await this.hub.renameDevice(a.id, a.alias)
        break
      case 'createGroup':
        await this.hub.createGroup(a.name, a.deviceId)
        break
      case 'renameGroup':
        await this.hub.renameGroup(a.id, a.name)
        break
      case 'deleteGroup':
        await this.hub.deleteGroup(a.id)
        break
      case 'setDeviceGroup':
        await this.hub.setDeviceGroup(a.id, a.groupId)
        break
      case 'setRelay':
        await this.hub.setRelay(a.id, a.enabled)
        break
      case 'setGroupRelays':
      case 'setRelays': {
        const targets = a.type === 'setGroupRelays' ? h.groups : h.devices
        const prior = targets.find((d) => d.id === a.id)?.relays ?? []
        if (
          !Array.isArray(a.models) ||
          a.models.some((id) => !prior.includes(id) && !this.relay.has(id))
        )
          throw Error('上游授权已变化，请刷新后重新选择。')
        if (a.type === 'setGroupRelays') await this.hub.setGroupRelays(a.id, a.models)
        else await this.hub.setRelays(a.id, a.models)
        break
      }
      case 'renameCenter': {
        const p = this.findPeer(a.id)
        const before = p.view.alias
        if (a.alias.trim()) p.view.alias = label(a.alias)
        else delete p.view.alias
        try {
          await this.save()
        } catch (e) {
          if (before) p.view.alias = before
          else delete p.view.alias
          throw e
        }
        this.refreshRoutes()
        break
      }
      case 'selectCenter':
        this.choose(this.findPeer(a.id))
        await this.save()
        break
      case 'hostModels': {
        if (!h.running || !provider(a.agent)) throw Error('请先启动中心并选择智能体。')
        delete h.catalog
        const item = this.s.cli?.items.find((i) => i.id === a.agent)
        if (this.cli && item && !item.manual && !this.cli.available(item.id)) {
          void this.cli
            .ensure(item.id)
            .then(() => {
              if (h.running && !this.closed && item.status === 'ready') void this.act(a)
            })
            .catch(() => {})
          break
        }
        const listing = await hostCatalog(this.cfg, a.agent, this.shutdownSignal.signal)
        this.cli?.catalogResult(a.agent)
        h.catalog = {
          agent: a.agent,
          ...(listing.toolMode && { toolMode: listing.toolMode }),
          models: listing.data.map(({ model, displayName }) => ({ model, displayName }))
        }
        break
      }
      case 'setGroupAccess':
      case 'setAccess': {
        if (!provider(a.agent)) throw Error('未知智能体。')
        const models = grant(a.models)
        if (models !== '*' && models.length) {
          const targets = a.type === 'setGroupAccess' ? h.groups : h.devices
          const previous = targets.find((d) => d.id === a.id)?.access[a.agent]
          const listed = h.catalog?.agent === a.agent ? h.catalog.models : []
          if (
            models.some(
              (m) =>
                !listed.some((r) => r.model === m) && !(Array.isArray(previous) && previous.includes(m))
            )
          )
            throw Error('请刷新中心的模型列表后选择。')
        }
        if (a.type === 'setGroupAccess') await this.hub.setGroupAccess(a.id, a.agent, models)
        else await this.hub.setAccess(a.id, a.agent, models)
        if (models.length && this.cli) void this.cfg.ensureCli?.(a.agent).catch(() => {})
        break
      }
      case 'updateDevice':
        this.hub.updateDevice(a.id, a.current, a.target)
        break
      case 'loadProfiles':
      case 'setProfilePool':
      case 'loadCodexAccounts':
      case 'setCodexPool': {
        const native = a.type === 'loadCodexAccounts' || a.type === 'setCodexPool'
        if (!native && a.agent !== 'pi' && a.agent !== 'cursor') throw Error('未知智能体。')
        const agent = native ? 'codex' : a.agent
        const pool = agent === 'codex' ? this.cfg.codexPool : this.cfg.profilePools?.[agent]
        if (!pool) throw Error('请在桌面中心设置账号分配。')
        if (a.type === 'loadCodexAccounts' || a.type === 'loadProfiles') await pool.refresh()
        else await this.save({ change: { agent, choice: await pool.validate(a.enabled, a.ids) } })
        break
      }
      case 'setUsage':
        this.usage.configure(a.settings)
        break
      case 'setDeviceLimit':
        if (!h.devices.some((d) => d.id === a.id)) throw Error('工作机未获授权。')
        this.usage.setLimit(a.id, a.limit)
        break
      case 'setName': {
        const name = label(a.name)
        if (name !== this.s.name) await this.save({ name })
        break
      }
      case 'setAutoUpdate':
        if (typeof a.enabled !== 'boolean') throw Error('请选择是否自动更新工作机。')
        if (h.autoUpdate !== a.enabled) await this.save({ autoUpdate: a.enabled })
        break
      case 'retryRuntime':
        if (this.cli) void this.cli.ensure('codex', true).catch(() => {})
        else if (this.s.runtime.status === 'error') this.prepare()
        break
      case 'startHost': {
        if (
          h.running ||
          typeof a.address !== 'string' ||
          !Number.isInteger(a.port) ||
          a.port < 1024 ||
          a.port > 65535
        )
          throw Error('请确认本机私网地址和端口。')
        const targets = this.scanInterfaces(a.address)
        const name = label(a.name)
        await this.hub.start(targets, a.port, name, this.legacyAgy)
        this.s.name = name
        this.legacyAgy = false
        Object.assign(h, {
          running: true,
          address: a.address,
          port: a.port,
          autoStart: a.autoStart === true
        })
        try {
          await this.save()
        } catch (error) {
          await this.hub.stop()
          h.autoStart = false
          throw error
        }
        break
      }
      case 'listenHost': {
        if (!h.running) throw Error('请先启动中心。')
        if (typeof a.address !== 'string') throw Error('请确认本机私网地址和端口。')
        const targets = this.scanInterfaces(a.address)
        await this.hub.listen(targets, () => this.save({ address: a.address }))
        h.address = a.address
        break
      }
      case 'stopHost':
        await this.hub.stop()
        h.running = false
        h.autoStart = false
        await this.save()
        break
      case 'invite':
        this.hub.invite(a.address)
        break
      case 'decide':
        // 排队期间同一设备可能发起新申请，命令行核对码必须仍匹配。
        if (a.code !== undefined && !this.hub.pending().some((p) => p.id === a.id && p.code === a.code))
          throw Error('配对申请已变化，请重新核对。')
        await this.hub.decide(a.id, a.accept === true, a.groupId)
        break
      case 'revoke':
        await this.hub.revoke(a.id)
        break
      case 'refresh':
        this.scanInterfaces()
        if (h.running && h.address === 'all') await this.hub.listen(listenAddresses('all', h.addresses))
        await this.focus()
        for (const p of this.peers) {
          p.center?.refreshUsage()
          this.sync(p)
        }
        break
      case 'clearError':
        break
      case 'pair': {
        const pin = invitationPin(a.invitation)
        if (pin === this.hub.pin) throw Error('不能连接本机启动的中心。')
        if (this.peers.some((p) => p.pin === pin)) throw Error('此中心已在列表中，请直接重连。')
        if (this.peers.length >= 16) throw Error('最多可保存 16 个中心。')
        this.s.name = label(a.name)
        const peer = new Peer(this.svc.secrets, {
          id: this.peers.some((p) => p.id === 'primary') ? randomUUID() : 'primary'
        })
        peer.pin = pin
        this.peers.push(peer)
        this.choose(peer)
        this.dial(peer, a.invitation)
        break
      }
      case 'reconnect':
        this.dial(this.findPeer(a.centerId), null)
        break
      case 'clearHistory':
        await this.clearHistory()
        break
      case 'disconnect':
      case 'forget': {
        const peer = this.findPeer(a.centerId)
        // 列表确认后、动作出队前可能已经自动重连，不能凭离线确认中断新会话。
        if (
          a.type === 'forget' &&
          a.offlineOnly &&
          (!a.centerId || !peer.view.saved || peer.link || peer.view.status === 'pending')
        )
          throw Error('中心连接状态已变化，请重新确认移除。')
        await this.disconnectManually(peer, a.type === 'forget')
        break
      }
      case 'keepCommand':
        await this.keepCommand(a.target)
        break
      case 'setFullAccess':
        if (a.fullAccess !== true) throw Error('请选择项目的执行权限。')
        await this.grantAccess(a.grantId)
        break
      case 'setSessionAccess':
        if (a.fullAccess !== true) throw Error('请选择会话的执行权限。')
        await this.sessionAccess(a.id, true)
        break
      case 'approve':
        {
          const match = this.peers.find((p) => p.state.sessions.some((s) => s.approval?.id === a.id))
          if (!match?.sessions) throw Error('该审批已经失效。')
          await match.sessions.approve(
            a.id,
            a.accept === true,
            a.scope,
            a.via === 'control' ? 'control' : 'panel'
          )
        }
        break
      case 'cancel':
        for (const p of this.peers) p.sessions?.cancel(a.id)
        break
      default:
        throw Error('不支持此操作。')
    }
  }
  private async restoreOnDisable() {
    const { commandSettings, isDisabled } = this.svc
    if (!commandSettings || !isDisabled || (!this.commands.pending && !this.configuring)) return
    if (!(await isDisabled())) return
    if (this.configuring) await Promise.all([this.queue, this.syncing])
    await this.commands.onDisable(() => commandSettings(200))
  }
  async shutdown() {
    this.closed = true
    this.shutdownSignal.abort()
    const stopping = this.cli?.close()
    clearTimeout(this.timer)
    this.updateQueue.stop()
    this.lease?.close()
    for (const p of this.peers) p.release('插件正在停止。')
    // 停用只有两秒，不能排在模型准备、网络收尾或无关的面板操作之后。
    const restore = this.restoreOnDisable()
    await this.queue
    await Promise.all(this.peers.map((p) => p.syncing))
    await this.syncing
    await this.preparing
    await stopping
    await this.saveQueue
    await this.hub.stop()
    this.usage.close()
    await this.diagnostics.close().catch(() => {})
    await restore
  }
}
