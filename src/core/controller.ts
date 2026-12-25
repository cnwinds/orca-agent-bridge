import { emptyTrust, restoreTrust, trusted, withTrust, type Trust } from './trust.ts'
import { installedVersion, UpdateClient, type Install } from '../update/channel.ts'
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
import { addresses, usableRoot } from './platform.ts'
import { connect, Hub, type Link, type SecretStore } from './transport.ts'
import { provider, grant } from './access.ts'
import { serveConnection, hostCatalog, codexCatalog, type Runtime } from './center.ts'
import { Usage } from './usage.ts'
import { CodexPool, type AccountReader } from './codex-pool.ts'
import type { PoolChoice } from './account-pool.ts'
import { ProfilePool, type ProfileReader } from './profile-pool.ts'
import { nativeCatalogs } from './native-catalog.ts'
import { NativeLease } from '../native/lease.ts'
import { installNative, type NativeInstall, type Installed } from '../native/install.ts'
import { Conversation } from './client.ts'
import type { CommandSettings } from '../native/orca-commands.ts'
import { CommandBackups, keepCommand, syncCommands } from '../native/command-setup.ts'
import type { PrepareRuntime, PreparedRuntime } from './runtime.ts'

const profileAgents = ['cursor', 'pi'] as const
type LocalWorkspace = State['workspace']
type Workspace = NonNullable<LocalWorkspace>
type Prefs = {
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
  trust?: Trust
  antigravity?: boolean
}
export type Services = {
  usageFile?: string
  readAccounts?: AccountReader
  profiles?: Partial<Record<ProfileAgent, ProfileReader>>
  prepare?: PrepareRuntime
  installUpdate?: Install
  nativeInstall?: NativeInstall
  commandSettings?: (timeoutMs?: number) => CommandSettings
  isDisabled?: () => Promise<boolean>
  secrets: SecretStore
  getPrefs: () => Promise<Partial<Prefs>>
  save: (prefs: Prefs) => Promise<void>
  focus: () => Promise<LocalWorkspace>
  notify: (state: State) => void
}
function friendly(e: unknown) {
  return e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)
    ? e.message.slice(0, 480)
    : '操作失败，请检查工作区、系统钥匙串和连接状态。'
}
function label(s: string) {
  if (!s.trim() || s.trim().length > 40 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(s))
    throw Error('请输入 1 到 40 个可见字符作为名称。')
  return s.trim()
}
export class Controller {
  private s = initialState()
  private svc: Services
  private cfg: Runtime
  private usage: Usage
  private hub: Hub
  private client?: Link
  private attempt?: AbortController
  private retry?: NodeJS.Timeout
  private delay = 3000
  private conversation?: Conversation
  private lease?: NativeLease
  private armed?: State['native']
  // 正在读取中心目录。期间同一连接不能启动会话。
  private syncing: Promise<void> = Promise.resolve()
  private changingAccess = false
  private accessTicket = 0
  private syncError = ''
  private installed?: Installed
  private closed = false
  private auto = false
  private seq = 0
  private timer?: NodeJS.Timeout
  private queue = Promise.resolve()
  private preparing?: Promise<void>
  private shutdownSignal = new AbortController()
  private restore: Partial<Prefs> = {}
  private trust = emptyTrust()
  private updater?: UpdateClient
  private syncTicket = 0
  private syncRetry?: NodeJS.Timeout
  private refreshAfterSession = false
  private saveQueue = Promise.resolve()
  private configuring = false
  private commands: CommandBackups
  // 仅供尚未迁移的旧设备首次启动中心时恢复实际权限。
  private legacyAgy = false
  constructor(cfg: Runtime, svc: Services) {
    this.svc = svc
    this.commands = new CommandBackups(svc.secrets)
    this.cfg = cfg
    this.usage = cfg.usage ??= new Usage(svc.usageFile, () => this.update())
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
    this.trust = restoreTrust(old.trust)
    this.legacyAgy = old.antigravity === true
    this.cfg.codexPool?.configure(old.codexPool)
    for (const id of profileAgents) this.cfg.profilePools?.[id]?.configure(old.profilePools?.[id])
    this.s.host.autoUpdate = old.autoUpdate !== false
    this.hub.setAutoUpdate(this.s.host.autoUpdate)
    this.s.name = old.name || hostname().slice(0, 40) || '本机'
    this.s.host.addresses = addresses()
    this.s.host.address = this.s.host.addresses.includes(old.address || '')
      ? old.address!
      : this.s.host.addresses[0] || ''
    this.s.host.port = old.port || 47681
    this.s.client.host = old.host || ''
    try {
      this.s.client.saved = !!(await this.svc.secrets.get('pair'))
    } catch (e) {
      this.s.error = friendly(e)
    }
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
    if (this.cfg.binary) {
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
        this.update()
      })
      .finally(() => {
        this.preparing = undefined
      })
  }
  private async ready(info: PreparedRuntime) {
    if (this.closed) return
    const old = this.restore
    this.cfg.binary = info.binary
    this.s.version = info.version
    if (old.nativeInstalled === true) {
      try {
        const { command } = (this.installed = installNative(this.cfg.binary, this.svc.nativeInstall))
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
      // 仅在用户选过的同一地址恢复服务，网卡变化时不切换到其他接口。
      if (old.address && old.address === this.s.host.address && old.port) {
        try {
          await this.hub.start(old.address, old.port, this.s.name, this.legacyAgy)
          this.legacyAgy = false
          Object.assign(this.s.host, { running: true, autoStart: true })
        } catch (e) {
          this.s.error = friendly(e)
        }
      } else this.s.error = '原监听地址已不可用。请在「作为中心」确认私网地址后重新启动。'
      this.update()
    }
    if (this.closed) return
    this.s.runtime = { status: 'ready', source: info.source, received: 0, total: 0, message: '' }
    if (old.auto && this.s.client.saved && !this.closed) {
      this.auto = true
      this.dial(null)
    }
    this.update()
  }
  private save(autoUpdate?: boolean, change?: { agent: 'codex' | ProfileAgent; choice: PoolChoice }) {
    const { name, host, client } = this.s
    const prefs = {
      ...(this.legacyAgy ? { antigravity: true } : {}),
      name,
      address: host.address,
      port: host.port,
      auto: this.auto,
      host: client.host,
      autoStart: host.autoStart,
      ...(this.installed ? { nativeInstalled: true } : {})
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
        trust: this.trust,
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
    h.invitation = iv?.invitation || ''
    h.expires = iv?.expires || 0
    h.pending = this.hub.pending()
    h.devices = this.hub.devices()
    h.usage = this.usage.view(h.devices)
    if (this.cfg.codexPool) h.codexPool = this.cfg.codexPool.snapshot()
    for (const id of profileAgents) {
      const pool = this.cfg.profilePools?.[id]
      if (pool) h.profilePools[id] = pool.snapshot()
    }
    this.updater?.idleChanged()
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
  private idleForUpdate() {
    return (
      !this.closed &&
      !this.s.client.configuring &&
      !this.configuring &&
      !this.changingAccess &&
      !!this.client &&
      this.s.chat.status === 'idle' &&
      !this.lease?.claimed &&
      !this.s.host.pending.length &&
      !this.s.host.devices.some((d) => d.online) &&
      !this.s.host.invitation
    )
  }
  private retrySync() {
    clearTimeout(this.syncRetry)
    if (this.closed || !this.client) return
    this.syncRetry = setTimeout(() => this.sync(), 30000)
    this.syncRetry.unref()
  }
  // 把中心已授权的全部模型接到当前项目的 Pi Chat。会话进行中不打断，结束后再同步。
  private sync() {
    const session = this.conversation
    const workspace = this.s.workspace
    const offered = this.s.client.agents
    const settings = this.svc.commandSettings
    if (this.closed || !session || !offered || !settings || this.client?.id !== this.trust.pin) return
    clearTimeout(this.syncRetry)
    if (this.lease?.claimed) {
      this.refreshAfterSession = true
      return
    }
    this.refreshAfterSession = false
    const ticket = ++this.syncTicket
    const current = () => !this.closed && this.conversation === session && this.syncTicket === ticket
    this.s.client.configuring = true
    this.update()
    // 读取目录可能很慢，不占用面板操作的队列。
    const run = this.syncing.then(async () => {
      if (!current()) return
      try {
        if (this.s.updates.status === 'installing') return
        if (this.lease?.claimed) {
          this.refreshAfterSession = true
          return
        }
        if (!offered.length) this.lease?.close()
        if (!this.installed && (offered.length || this.commands.pending)) {
          this.installed = installNative(this.cfg.binary, this.svc.nativeInstall)
          await this.save()
        }
        const installed = this.installed
        if (!current() || !installed) return
        // 先发布临时路由，再更新宿主命令，保证 Orca 首次探测就能读取中心目录。
        let failure: unknown
        if (workspace && offered.length) {
          try {
            await this.arm(installed, session, workspace, offered, current)
          } catch (e) {
            failure = e
            if (current()) this.lease?.close()
          }
        }
        if (!current()) return
        this.configuring = true
        try {
          // 首次接管前必须已有可用模型，不因中心未安装 CLI 覆盖工作机 Pi。
          // 接管后暂时读不到目录时保持不变，避免悄悄改用本机账号。
          const usable = this.lease || this.s.nativeCommands?.pi === 'managed'
          this.s.nativeCommands = await syncCommands(
            settings(),
            this.commands,
            installed.command,
            offered.length && usable ? ['pi'] : []
          )
        } finally {
          this.configuring = false
        }
        if (!current()) return
        if (failure) throw failure
        // 只收回同步自己的提示，不清除其他操作的错误。
        if (this.syncError && this.s.error === this.syncError) this.s.error = ''
        this.syncError = ''
        if (this.lease && this.s.native.providers?.length !== offered.length) this.retrySync()
      } catch (e) {
        if (current()) {
          this.s.error = this.syncError = friendly(e)
          this.retrySync()
        }
      } finally {
        if (current()) {
          delete this.s.client.configuring
          this.update()
        }
      }
    })
    this.syncing = run.catch(() => {})
  }
  workspaceChanged(id: string | undefined) {
    if (!id || id !== this.s.workspace?.id) {
      this.syncTicket++
      delete this.s.client.configuring
    }
    // 先处理事件中的工作区变化，不能等异步查询结束后才撤销。终端改名也会触发同一事件。
    if (!id || id !== this.s.workspace?.id) this.lease?.close()
    if (this.s.chat.fullAccess && (!id || id !== this.s.workspace?.id))
      this.conversation?.stop('工作区变更，本次会话已停止。')
    return this.focus()
  }
  async focus(requireCurrent = false) {
    const seq = ++this.seq
    let w: LocalWorkspace = null
    try {
      const current = await this.svc.focus()
      if (current) w = { ...current, path: usableRoot(current.path) }
    } catch {
      /* 无法确定执行目录时不允许启动或审批。 */
    }
    if (this.closed || this.seq !== seq) {
      if (requireCurrent) throw Error('工作区正在变化，请核对目录后重试。')
      return
    }
    const changed =
      this.s.chat.path !== w?.path || (this.s.chat.fullAccess && this.s.workspace?.id !== w?.id)
    const moved = this.s.workspace?.id !== w?.id || this.s.workspace?.path !== w?.path
    if (moved) {
      this.syncTicket++
      this.lease?.close()
    }
    this.s.workspace = w
    if (
      changed &&
      (this.s.chat.fullAccess || this.s.chat.status === 'busy' || this.s.chat.status === 'starting')
    ) {
      this.conversation?.stop('工作区变更，本次会话已停止。')
    }
    this.update()
    if (
      moved ||
      (!requireCurrent &&
        !this.lease &&
        !this.s.client.configuring &&
        w &&
        this.s.client.agents?.length &&
        !this.s.error)
    )
      this.sync()
  }
  private offline() {
    clearTimeout(this.syncRetry)
    this.refreshAfterSession = false
    delete this.s.client.configuring
    // 已关闭的下载器不会再回写状态，重连时由新中心重新发布版本。
    this.s.updates = {
      ...initialState().updates,
      current: this.s.updates.current
    }
    delete this.s.client.agents
    this.s.client.status = this.s.client.saved ? 'offline' : 'idle'
    this.s.client.code = ''
    this.update()
    if (this.auto && !this.closed && this.s.client.saved) {
      clearTimeout(this.retry)
      this.retry = setTimeout(() => this.dial(null), this.delay)
      this.delay = Math.min(60000, this.delay * 2)
    }
  }
  private dial(invitation: string | null) {
    clearTimeout(this.retry)
    if (this.attempt || this.client || this.closed) throw Error('请先断开当前连接。')
    const a = (this.attempt = new AbortController())
    this.s.client.status = 'connecting'
    this.s.client.code = ''
    this.update()
    void connect(
      this.svc.secrets,
      this.s.name,
      invitation,
      (code, host) => {
        if (this.attempt !== a || this.closed) return
        Object.assign(this.s.client, { code, host, status: 'pending' })
        this.update()
      },
      a.signal
    )
      .then((link) => {
        if (this.closed || this.attempt !== a) {
          link.close()
          return
        }
        this.attempt = undefined
        this.client = link
        this.auto = true
        this.delay = 3000
        this.s.error = ''
        Object.assign(this.s.client, { status: 'online', host: link.name, code: '', saved: true })
        if (this.trust.pin !== link.id) this.trust = emptyTrust(link.id)
        this.s.updates = {
          ...initialState().updates,
          current: this.s.updates.current
        }
        if (this.cfg.pluginDir && this.svc.installUpdate) {
          this.updater = new UpdateClient(
            link,
            this.cfg.pluginDir,
            this.svc.installUpdate,
            this.s.updates,
            () => this.client === link && this.idleForUpdate(),
            () => this.update()
          )
        }
        this.conversation = new Conversation(
          link,
          this.s,
          this.cfg.binary,
          () => this.update(),
          (e) => {
            const lease = this.lease
            if (!lease?.claimed || this.client !== link) return
            if (e.type === 'ready') lease.ready(e.model, e.effort)
            else if (e.type === 'closed') lease.end(e.text)
            else lease.event(e)
          },
          this.updater,
          () => {
            if (this.client === link) this.sync()
          }
        )
        link.onClose(() => {
          if (this.client !== link) return
          this.syncTicket++
          this.updater = undefined
          this.lease?.close('设备已断开。')
          this.client = undefined
          this.conversation?.dispose()
          this.conversation = undefined
          this.s.error = '与中心的连接已断开。本机会话已结束。'
          this.offline()
        })
        this.sync()
        void this.save().catch((e) => {
          this.s.error = friendly(e)
          this.update()
        })
        this.update()
      })
      .catch((e) => {
        if (this.closed || this.attempt !== a) return
        this.attempt = undefined
        this.s.error = friendly(e)
        this.offline()
      })
  }
  private disconnect() {
    this.syncTicket++
    this.updater?.close()
    this.updater = undefined
    this.lease?.close()
    this.auto = false
    clearTimeout(this.retry)
    const a = this.attempt
    this.attempt = undefined
    a?.abort()
    const link = this.client
    this.client = undefined
    link?.close()
    this.conversation?.dispose()
    this.conversation = undefined
    this.offline()
  }
  private async disconnectManually(forget: boolean) {
    this.restore.auto = false
    this.disconnect()
    await this.syncing
    try {
      if (forget) {
        await this.svc.secrets.delete('pair')
        this.trust = emptyTrust()
        this.s.updates = { ...initialState().updates, current: this.s.updates.current }
        this.s.client = initialState().client
      }
      await this.save()
    } finally {
      const open = this.svc.commandSettings

      if (open && this.commands.pending && !this.closed) {
        const restored = await this.commands.onDisconnect(open)
        const before = this.s.nativeCommands
        const status: NativeCommands = restored ? {} : await this.commands.load(open)
        for (const agent of ['codex', 'antigravity', 'pi', 'cursor'] as const) {
          if (before?.[agent] === 'existing') status[agent] = 'existing'
        }
        this.s.nativeCommands = status
        if (!restored) this.s.error = '已断开，部分启动设置未能自动恢复，手动修改过的命令会保留。'
      }
    }
  }

  private active() {
    if (!this.conversation || !this.client) throw Error('请先连接中心。')
    return this.conversation
  }
  // 停用或手动断开时，未能还原的入口保留备份，由用户决定以现值为准。
  private async keepCommand(target: NativeCommand) {
    const open = this.svc.commandSettings
    if (!open) throw Error('当前环境不支持修改启动设置。')
    await this.syncing
    this.configuring = true
    this.updater?.idleChanged()
    try {
      await keepCommand(open(), this.commands, target)
      if (this.s.nativeCommands) delete this.s.nativeCommands[target]
    } finally {
      this.configuring = false
      this.updater?.idleChanged()
    }
    this.sync()
  }

  // 读取全部已授权服务的目录并发布到当前项目。已有授权时只更换目录，不影响打开的窗口。
  private async arm(
    installed: Installed,
    session: Conversation,
    w: Workspace,
    offered: Provider[],
    current: () => boolean
  ) {
    const windows = await nativeCatalogs(session, offered, current)
    if (!current()) return
    // 升权还在保存时按逐次审批处理，由升权流程自己生效。
    const fullAccess = !this.changingAccess && trusted(this.trust, w, offered)
    const grant: State['native'] = {
      status: 'armed',
      providers: Object.keys(windows) as Provider[],
      fullAccess,
      path: w.path,
      model: ''
    }
    if (this.lease) {
      if (this.lease.fullAccess !== fullAccess) this.lease.changeAccess(fullAccess)
      this.lease.update(windows)
      this.armed = grant
      const { grantId = randomUUID() } = this.s.native
      this.s.native = {
        ...grant,
        grantId: this.s.native.fullAccess === fullAccess ? grantId : randomUUID()
      }
      return
    }
    // 每次操作前核对宿主的当前项目，防止切换项目后仍在旧目录执行。
    const ensureCurrent = async (isCurrent: () => boolean) => {
      try {
        const focus = await this.svc.focus()
        if (
          this.closed ||
          this.lease !== lease ||
          session !== this.conversation ||
          !focus ||
          focus.id !== w.id ||
          usableRoot(focus.path) !== w.path ||
          this.s.workspace?.path !== w.path ||
          this.s.workspace.id !== w.id
        )
          throw Error()
      } catch {
        if (isCurrent()) lease.close()
        throw Error('当前项目已变化，请切回原项目后新建 Pi Chat。')
      }
      if (!isCurrent() || this.s.updates.status === 'installing') throw Error('Pi Chat 已断开。')
    }
    const show = (agent: Provider, model: string) => {
      const native = this.s.native
      native.agent = agent
      native.model = model
      const label = lease.label(agent, model)
      if (label) native.modelLabel = label
      else delete native.modelLabel
      delete native.effort
    }
    const lease: NativeLease = new NativeLease(installed.directory, {
      windows,
      workspace: w.path,
      fullAccess,
      canReplace: () => this.s.chat.status === 'ready' && !this.s.chat.approval,
      rejected: (reason) => {
        if (this.lease !== lease) return
        this.s.error = reason
        this.update()
      },
      start: async (model, agent, isCurrent) => {
        // 中心同一连接不能同时读取目录和启动会话。
        await this.syncing
        await ensureCurrent(isCurrent)
        if (!lease.offers(agent, model)) throw Error('中心已不再提供该模型，请重新选择。')
        this.s.error = ''
        this.s.native.status = 'active'
        this.s.native.grantId = randomUUID()
        show(agent, model)
        session.start(w.path, model, lease.fullAccess, agent)
      },
      send: async (text, effort, model, isCurrent) => {
        await ensureCurrent(isCurrent)
        session.send(text, effort, model)
        const { native } = this.s
        if (model && native.agent && native.model !== model) show(native.agent, model)
        if (effort) native.effort = effort
      },
      cancel: () => {
        if (this.lease === lease) session.cancel()
      },
      release: () => {
        if (this.lease !== lease || !this.armed) return
        session.stop()
        this.s.native = { ...this.armed, grantId: randomUUID(), fullAccess: lease.fullAccess }
        if (this.refreshAfterSession)
          queueMicrotask(() => {
            if (this.lease === lease && !lease.claimed) this.sync()
          })
        this.update()
      },
      closed: (reason) => {
        if (this.lease !== lease) return
        this.lease = undefined
        this.armed = undefined
        this.s.native = initialState().native
        if (this.s.chat.status !== 'idle' && session === this.conversation) session.stop()
        if (reason) {
          this.s.error = reason
          this.retrySync()
        }
        this.update()
      }
    })
    this.lease = lease
    try {
      await lease.listen()
      if (this.lease !== lease || !current()) return lease.close()
      // 本机端口和启动器路由均已就绪，此时才能提示用户新建 Pi Chat。
      this.armed = grant
      this.s.native = { ...grant, grantId: randomUUID() }
    } catch (e) {
      lease.close()
      throw e
    }
  }
  private async changeAccess({ fullAccess, grantId }: Extract<Action, { type: 'setFullAccess' }>) {
    // 升权仍在核对或保存时撤回，迟到的结果不会生效。
    if (this.changingAccess && fullAccess === false) {
      this.accessTicket++
      return
    }
    const session = this.active()
    const lease = this.lease
    const w = this.s.workspace
    const ticket = ++this.accessTicket
    const current = () => {
      const { native, workspace } = this.s
      return (
        ticket === this.accessTicket &&
        !!grantId &&
        native.grantId === grantId &&
        native.fullAccess !== fullAccess &&
        session === this.conversation &&
        lease === this.lease &&
        !this.closed &&
        !!w &&
        workspace?.id === w.id &&
        workspace.path === w.path &&
        native.path === w.path
      )
    }
    if (
      typeof fullAccess !== 'boolean' ||
      !lease ||
      !w ||
      !current() ||
      this.changingAccess ||
      this.s.updates.status === 'installing'
    )
      throw Error('授权已变化，请核对后重试。')
    this.changingAccess = true
    this.updater?.idleChanged()
    const apply = () => {
      lease.changeAccess(fullAccess)
      this.s.native = { ...this.armed!, fullAccess, grantId: randomUUID() }
      this.armed = { ...this.armed!, fullAccess }
      this.update()
    }
    try {
      // 降权不能等待宿主查询或偏好写入。
      if (!fullAccess) {
        this.trust = withTrust(this.trust, w)
        try {
          apply()
        } finally {
          try {
            await this.save()
          } catch {
            throw Error('本次已关闭完全访问，但保存失败。重启前请重新切换一次。')
          }
        }
        return
      }
      await this.focus(true)
      if (!current()) throw Error('授权或项目已变化，请核对后重试。')
      const previous = this.trust
      const next = (this.trust = withTrust(previous, w, this.s.client.agents))
      try {
        await this.save()
        if (!current() || this.trust !== next) throw Error('授权或连接已变化，未开启完全访问。')
        apply()
      } catch (error) {
        // 保存期间切换项目、重新配对或撤销时，不能让迟到的操作恢复旧授权。
        if (this.trust === next) {
          this.trust = previous
          await this.save()
        }
        throw error
      }
    } finally {
      this.changingAccess = false
      this.updater?.idleChanged()
    }
  }
  async act(action: Action) {
    // 读取目录可能仍在等某个服务超时。先中止请求，再按顺序恢复命令。
    if ((action.type === 'disconnect' || action.type === 'forget') && this.s.client.configuring)
      this.disconnect()
    // 降权优先于正在等待宿主查询的动作。
    if (action.type === 'setFullAccess' && action.fullAccess === false) {
      this.s.error = ''
      try {
        await this.changeAccess(action)
      } catch (e) {
        this.s.error = friendly(e)
      }
      this.update()
      return this.snapshot()
    }
    const doOne = this.queue.then(async () => {
      if (this.closed) throw Error('插件正在停止。')
      this.s.error = ''
      try {
        await this.perform(action)
      } catch (e) {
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
      this.s.updates.status === 'installing' &&
      [
        'startHost',
        'invite',
        'keepCommand',
        'setUsage',
        'setDeviceLimit',
        'setAutoUpdate',
        'setCodexPool',
        'setProfilePool'
      ].includes(a.type)
    )
      throw Error('更新安装中，请等待插件重载。')
    if (['startHost', 'pair', 'reconnect'].includes(a.type) && this.s.runtime.status !== 'ready')
      throw Error(
        this.s.runtime.status === 'error' ? this.s.runtime.message : '正在准备执行器，请稍候。'
      )
    switch (a.type) {
      case 'hostModels': {
        if (!h.running || !provider(a.agent)) throw Error('请先启动中心并选择智能体。')
        delete h.catalog
        const listing = await hostCatalog(this.cfg, a.agent, this.shutdownSignal.signal)
        h.catalog = {
          agent: a.agent,
          models: listing.data.map(({ model, displayName }) => ({ model, displayName }))
        }
        break
      }
      case 'setAccess': {
        if (!provider(a.agent)) throw Error('未知智能体。')
        const models = grant(a.models)
        if (models !== '*' && models.length) {
          const previous = h.devices.find((d) => d.id === a.id)?.access[a.agent]
          const listed = h.catalog?.agent === a.agent ? h.catalog.models : []
          if (
            models.some(
              (m) =>
                !listed.some((r) => r.model === m) && !(Array.isArray(previous) && previous.includes(m))
            )
          )
            throw Error('请刷新中心的模型列表后选择。')
        }
        await this.hub.setAccess(a.id, a.agent, models)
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
        else await this.save(undefined, { agent, choice: await pool.validate(a.enabled, a.ids) })
        break
      }
      case 'setUsage':
        this.usage.configure(a.settings)
        break
      case 'setDeviceLimit':
        if (!h.devices.some((d) => d.id === a.id)) throw Error('工作机未获授权。')
        this.usage.setLimit(a.id, a.limit)
        break
      case 'setAutoUpdate':
        if (typeof a.enabled !== 'boolean') throw Error('请选择是否自动更新工作机。')
        if (h.autoUpdate !== a.enabled) await this.save(a.enabled)
        break
      case 'retryRuntime':
        if (this.s.runtime.status === 'error') this.prepare()
        break
      case 'startHost': {
        if (
          h.running ||
          !addresses().includes(a.address) ||
          !Number.isInteger(a.port) ||
          a.port < 1024 ||
          a.port > 65535
        )
          throw Error('请确认本机私网地址和端口。')
        this.s.name = label(a.name)
        await this.hub.start(a.address, a.port, this.s.name, this.legacyAgy)
        this.legacyAgy = false
        Object.assign(h, {
          running: true,
          address: a.address,
          port: a.port,
          autoStart: a.autoStart === true
        })
        await this.save()
        break
      }
      case 'stopHost':
        await this.hub.stop()
        h.running = false
        h.autoStart = false
        await this.save()
        break
      case 'invite':
        this.hub.invite()
        break
      case 'decide':
        await this.hub.decide(a.id, a.accept === true)
        break
      case 'revoke':
        await this.hub.revoke(a.id)
        break
      case 'refresh':
        h.addresses = addresses()
        await this.focus()
        this.sync()
        break
      case 'clearError':
        break
      case 'pair':
        if (this.s.client.saved) throw Error('如要改用另一台中心，请先忘记配对。')
        this.s.name = label(a.name)
        this.dial(a.invitation)
        break
      case 'reconnect':
        this.dial(null)
        break
      case 'disconnect':
      case 'forget':
        await this.disconnectManually(a.type === 'forget')
        break
      case 'keepCommand':
        await this.keepCommand(a.target)
        break
      case 'setFullAccess':
        await this.changeAccess(a)
        break
      case 'approve':
        if (a.accept) await this.focus(true)
        this.active().approve(a.id, a.accept === true)
        break
      case 'cancel':
        this.active().cancel()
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
    clearTimeout(this.timer)
    this.disconnect()
    // 停用只有两秒，不能排在模型准备、网络收尾或无关的面板操作之后。
    const restore = this.restoreOnDisable()
    await this.queue
    await this.syncing
    await this.preparing
    await this.saveQueue
    await this.hub.stop()
    this.usage.close()
    await restore
  }
}
