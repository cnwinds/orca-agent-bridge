import { windowFor, hosted } from '../protocol.ts'
import { emptyAutomation, matchRule, restoreAutomation, withRule, type Automation } from './automatic.ts'
import { verifiedAgy } from '../antigravity/catalog.ts'
import { installedVersion, UpdateClient, type Install } from '../update/channel.ts'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type { Action, State, NativeCommands, ProfileAgent, Provider } from '../protocol.ts'
import { initialState } from '../protocol.ts'
import { addresses, usableRoot } from './platform.ts'
import { connect, Hub, type Link, type SecretStore } from './transport.ts'
import { provider, extraAgent, grant, denied } from './access.ts'
import { serveConnection, safeModel, hostCatalog, codexCatalog, type Runtime } from './center.ts'
import { Usage } from './usage.ts'
import { CodexPool, type AccountReader } from './codex-pool.ts'
import type { PoolChoice } from './account-pool.ts'
import { ProfilePool, type ProfileReader } from './profile-pool.ts'
import { nativeCatalog } from './native-catalog.ts'
import { NativeLease } from '../native/lease.ts'
import { windowModels } from '../native/model-labels.ts'
import {
  installNative,
  localRouting,
  protectedWorkspace,
  type NativeInstall,
  type Installed
} from '../native/install.ts'
import { Conversation } from './client.ts'
import type { CommandSettings } from '../native/orca-commands.ts'
import {
  CommandBackups,
  configureCommands,
  restoreCommand,
  syncCommands
} from '../native/command-setup.ts'
import type { PrepareRuntime, PreparedRuntime } from './runtime.ts'

const profileAgents = ['cursor', 'pi'] as const
type LocalWorkspace = State['workspace']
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
  automation?: Automation
  antigravity?: boolean
}
export type Services = {
  directChat?: boolean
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
  private nativeGrant?: State['native']
  private changingAccess = false
  private installed?: Installed
  private closed = false
  private auto = false
  private seq = 0
  private timer?: NodeJS.Timeout
  private queue = Promise.resolve()
  private preparing?: Promise<void>
  private shutdownSignal = new AbortController()
  private restore: Partial<Prefs> = {}
  private automation = emptyAutomation()
  private updater?: UpdateClient
  private autoTicket = 0
  private directRetry?: NodeJS.Timeout
  private refreshAfterSession = false
  private saveQueue = Promise.resolve()
  private arming = false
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
    this.automation = restoreAutomation(old.automation)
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
        this.prepareNative()
      } catch {
        this.s.error = '原生启动器未能更新，请在侧栏重新准备启动器。'
      }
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
        automation: this.automation,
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
    if (this.svc.directChat) this.s.client.direct = true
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
    this.s.remembered = {
      count: this.automation.rules.length,
      all: this.automation.rules.some((r) => !r.id),
      current: !!matchRule(this.automation, this.s.workspace)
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
      !this.arming &&
      !this.configuring &&
      !this.changingAccess &&
      !!this.client &&
      this.s.chat.status === 'idle' &&
      (!this.lease || (this.lease.automatic && !this.lease.claimed)) &&
      !this.s.host.pending.length &&
      !this.s.host.devices.some((d) => d.online) &&
      !this.s.host.invitation
    )
  }
  private async remember(next: Automation) {
    const old = this.automation
    this.automation = next
    try {
      await this.save()
    } catch (e) {
      if (this.automation === next) this.automation = old
      throw e
    }
  }
  private retryDirect() {
    clearTimeout(this.directRetry)
    if (this.closed || !this.client || !this.svc.directChat) return
    this.directRetry = setTimeout(() => {
      // 部分目录暂不可用时，不能为了重试而断开正在选模型、尚未发首条消息的窗口。
      if (this.lease?.hasConnections && !this.lease.claimed) this.retryDirect()
      else this.prepareDirect()
    }, 30000)
    this.directRetry.unref()
  }
  // 配对信任只决定模型来自哪台中心。没有旧的执行授权时，一律逐次审批。
  // 同一轮工作中收到追加授权时，等窗口释放，避免中断正在执行的命令。
  private prepareDirect() {
    const session = this.conversation
    const workspace = this.s.workspace
    const offered = this.s.client.agents
    const settings = this.svc.commandSettings
    if (
      !this.svc.directChat ||
      this.closed ||
      !session ||
      !offered ||
      !settings ||
      !this.client ||
      this.client.id !== this.automation.pin
    )
      return
    clearTimeout(this.directRetry)
    if (this.lease?.claimed) {
      this.refreshAfterSession = true
      return
    }
    this.refreshAfterSession = false
    const ticket = ++this.autoTicket
    const current = () => !this.closed && this.conversation === session && this.autoTicket === ticket
    this.s.client.configuring = true
    this.update()
    const run = this.queue.then(async () => {
      if (!current()) return
      try {
        if (this.s.updates.status === 'installing') return
        if (this.lease?.claimed) {
          this.refreshAfterSession = true
          return
        }
        this.lease?.close()
        this.s.error = ''
        if (!this.installed && (offered.length || this.commands.pending)) {
          this.prepareNative()
          await this.save()
        }
        const installed = this.installed
        if (!current() || !installed) return
        localRouting(installed.directory, this.cfg.binary, offered.includes('codex'))
        // 先发布临时路由，再更新宿主命令，保证 Orca 首次探测就能读取中心目录。
        let failure: unknown
        if (workspace && offered.length) {
          const rule = matchRule(this.automation, workspace)
          const approved: Provider[] =
            rule?.providers ??
            (rule?.both
              ? ['codex', 'antigravity']
              : [rule?.agent ?? (rule?.agy ? 'antigravity' : 'codex')])
          const fullAccess =
            rule?.fullAccess === true && !rule.model && offered.every((id) => approved.includes(id))
          try {
            await this.armNative(
              {
                type: 'armNative',
                host: this.s.client.host,
                workspaceId: workspace.id,
                workspacePath: workspace.path,
                model: '',
                providers: [...offered],
                fullAccess,
                remember: 'project'
              },
              session,
              ticket
            )
          } catch (e) {
            failure = e
          }
        }
        if (!current()) return
        this.configuring = true
        try {
          // 只有共享服务实际就绪后才借用 Pi 窗口，不因未安装的中心 CLI 覆盖工作机 Pi。
          const active = offered.filter((id) => !hosted(id) || this.s.native.providers?.includes(id))
          const status = await syncCommands(settings(), this.commands, installed.command, [
            ...new Set(active.map(windowFor))
          ])
          this.s.nativeCommands = status
          if (!current()) return
          if (Object.values(status).includes('changed'))
            this.s.error = '检测到手动修改，已保留对应的本机命令。其他智能体不受影响。'
        } finally {
          this.configuring = false
        }
        if (failure) throw failure
        if (workspace && this.s.native.providers?.length !== offered.length && offered.length)
          this.retryDirect()
      } catch (e) {
        if (current()) {
          this.lease?.close()
          this.s.error = friendly(e)
          this.retryDirect()
        }
      } finally {
        if (current()) {
          delete this.s.client.configuring
          this.update()
        }
      }
    })
    this.queue = run.catch(() => {})
  }
  private autoArm() {
    if (this.svc.directChat) {
      if (!this.lease && !this.s.client.configuring) this.prepareDirect()
      return
    }
    const w = this.s.workspace
    const session = this.conversation
    const rule = matchRule(this.automation, w)
    if (
      !w ||
      !session ||
      !rule ||
      this.lease ||
      !this.installed ||
      this.closed ||
      this.client?.id !== this.automation.pin
    )
      return
    const ticket = ++this.autoTicket
    const run = this.queue.then(async () => {
      if (
        ticket !== this.autoTicket ||
        this.lease ||
        this.closed ||
        session !== this.conversation ||
        this.s.chat.status !== 'idle' ||
        this.s.updates.status === 'installing' ||
        this.client?.id !== this.automation.pin ||
        rule !== matchRule(this.automation, this.s.workspace)
      )
        return
      try {
        let providers = rule.providers
        if (providers) {
          const offered = await session.nativeProviders()
          providers = providers.filter((id) => offered.includes(id))
          if (!providers.length) throw Error(denied)
          if (this.closed || ticket !== this.autoTicket) return
        }
        // 记住项目不等于启动命令仍归设备桥管理。恢复后等用户再次配置，
        // 否则旧的自动授权会占住入口，导致一键配置无法使用。
        if (this.svc.commandSettings) {
          const live = await this.svc.commandSettings().read()
          const command = this.s.native.command
          const needsCodex = providers
            ? providers.some((id) => id !== 'antigravity')
            : !rule.agy || rule.both
          const needsAgy = providers ? providers.includes('antigravity') : rule.agy
          if (
            ticket !== this.autoTicket ||
            this.closed ||
            (needsCodex && live.codex !== command) ||
            (needsAgy &&
              live.antigravity !== command.replace(/ --orca-workspace$/, ' --orca-antigravity'))
          )
            return
        }
        await this.armNative(
          {
            type: 'armNative',
            host: this.s.client.host,
            workspaceId: w.id,
            workspacePath: w.path,
            fullAccess: rule.fullAccess,
            model: rule.model,
            ...(providers ? { providers } : {}),
            ...(rule.agent ? { agent: rule.agent } : {}),
            ...(rule.agy ? { agy: true } : {}),
            ...(rule.both ? { both: true } : {}),
            remember: rule.id ? 'project' : 'all'
          },
          session,
          ticket
        )
      } catch (e) {
        if (ticket === this.autoTicket) this.s.error = friendly(e)
      }
      this.update()
    })
    this.queue = run.catch(() => {})
  }
  workspaceChanged(id: string | undefined) {
    if (!id || id !== this.s.workspace?.id) {
      this.autoTicket++
      delete this.s.client.configuring
    }
    // 先处理事件中的工作区变化，不能等异步查询结束后才撤销。终端改名也会触发同一事件。
    if (this.lease && (!id || id !== this.s.workspace?.id))
      this.lease.close(this.lease.automatic ? '' : '工作区已切换，原生会话授权已撤销。')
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
    if (moved) this.autoTicket++
    if (this.lease && moved)
      this.lease.close(this.lease.automatic ? '' : '工作区已变化，原生会话授权已撤销。')
    this.s.workspace = w
    if (
      changed &&
      (this.s.chat.fullAccess || this.s.chat.status === 'busy' || this.s.chat.status === 'starting')
    ) {
      this.conversation?.stop('工作区变更，本次会话已停止。')
    }
    this.update()
    if (this.svc.directChat) {
      if (
        moved ||
        (!requireCurrent &&
          !this.lease &&
          !this.s.client.configuring &&
          w &&
          this.s.client.agents?.length &&
          !this.s.error)
      )
        this.prepareDirect()
    } else if (moved || (!requireCurrent && !this.lease && !this.arming && !this.s.error)) this.autoArm()
  }
  private offline() {
    clearTimeout(this.directRetry)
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
        if (this.automation.pin !== link.id) this.automation = emptyAutomation(link.id)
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
            else if (e.type === 'closed') lease.close(e.text)
            else lease.event(e)
          },
          this.updater,
          () => {
            if (this.svc.directChat && this.client === link) this.prepareDirect()
          }
        )
        link.onClose(() => {
          if (this.client !== link) return
          this.autoTicket++
          this.updater = undefined
          this.lease?.close('设备已断开。')
          this.client = undefined
          this.conversation?.dispose()
          this.conversation = undefined
          this.s.error = '与中心的连接已断开。本机会话已结束。'
          this.offline()
        })
        this.autoArm()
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
    this.autoTicket++
    this.updater?.close()
    this.updater = undefined
    // 手动断开会恢复本机设置，按用户主动撤销处理。异常掉线仍保留项目失效保护。
    this.lease?.close(this.closed ? '设备已断开。' : '')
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
    try {
      if (forget) {
        await this.svc.secrets.delete('pair')
        this.automation = emptyAutomation()
        this.s.updates = { ...initialState().updates, current: this.s.updates.current }
        this.s.client = initialState().client
        if (this.svc.directChat) this.s.client.direct = true
      }
      await this.save()
    } finally {
      const open = this.svc.commandSettings
      if (this.svc.directChat && this.installed) {
        try {
          localRouting(this.installed.directory, this.cfg.binary, false)
        } catch {
          this.s.error = '恢复本机启动器失败，请检查本机存储。'
        }
      }
      if (open && this.commands.pending && !this.closed) {
        const restored = await this.commands.onDisconnect(open)
        const before = this.s.nativeCommands
        const status: NativeCommands = restored ? {} : await this.commands.load(open)
        for (const agent of ['codex', 'antigravity', 'pi', 'cursor'] as const) {
          if (before?.[agent] === 'existing') status[agent] = 'existing'
        }
        this.s.nativeCommands = status
        if (!restored)
          this.s.error = '已断开，部分启动设置未恢复。请在高级设置中核对，手动修改的命令会保留。'
      }
    }
  }

  private active() {
    if (!this.conversation || !this.client) throw Error('请先连接中心。')
    return this.conversation
  }
  private syncNativeProtection(restore = false) {
    if (!this.installed) throw Error('请先准备原生启动器。')
    const blocked = protectedWorkspace(this.installed.directory, restore)
    // Orca 按 JSON 值校验整个面板响应。无保护时须省略字段，不能显式写入 undefined。
    if (blocked === undefined) delete this.s.native.blocked
    else this.s.native.blocked = blocked
  }

  private prepareNative() {
    this.installed = installNative(
      this.cfg.binary,
      this.svc.nativeInstall,
      !!this.svc.directChat && (this.auto || this.restore.auto === true)
    )
    this.s.native.command = this.installed.command
    this.syncNativeProtection()
  }

  private async changeCommand(a: Extract<Action, { type: 'configureCommands' | 'restoreCommand' }>) {
    if (this.lease || this.s.chat.status !== 'idle') throw Error('请先结束当前会话或撤销原生授权。')
    const { commandSettings } = this.svc
    if (!commandSettings) throw Error('当前环境不支持一键配置，请手动填写命令。')
    this.configuring = true
    this.updater?.idleChanged()
    try {
      if (a.type === 'restoreCommand') {
        await restoreCommand(commandSettings(), this.commands, a.target)
        if (this.s.nativeCommands) delete this.s.nativeCommands[a.target]
      } else {
        const offered = this.s.client.agents
        const canCodex = offered?.some((id) => id === 'codex' || extraAgent(id))
        const canAgy = offered?.includes('antigravity')
        if (
          !(a.target === 'codex'
            ? canCodex
            : a.target === 'antigravity'
              ? canAgy
              : a.target === 'both' && canCodex && canAgy)
        )
          throw Error('请先连接中心并选择获准的原生服务。')
        // 命令仅来自本机已校验的启动器。面板和中心都不能指定可执行路径或参数。
        this.prepareNative()
        await this.save()
        if (this.closed) throw Error('插件正在停止。')
        const result = await configureCommands(
          commandSettings(),
          this.commands,
          this.s.native.command,
          a.target
        )
        this.s.nativeCommands = { ...this.s.nativeCommands, ...result }
      }
    } catch (e) {
      // 中途失败也要让用户能找到尚未恢复的单项备份。
      if (!this.closed) this.s.nativeCommands = await this.commands.load(commandSettings)
      throw e
    } finally {
      this.configuring = false
      this.updater?.idleChanged()
    }
  }

  private async armNative(
    a: Extract<Action, { type: 'armNative' }>,
    session: Conversation,
    ticket?: number
  ) {
    this.arming = true
    this.updater?.idleChanged()
    try {
      await this.prepareLease(a, session, ticket)
    } finally {
      this.arming = false
      this.updater?.idleChanged()
    }
  }
  private async prepareLease(
    a: Extract<Action, { type: 'armNative' }>,
    session: Conversation,
    ticket?: number
  ) {
    const continuous = a.remember === 'project' || a.remember === 'all'
    if (!this.installed || this.lease || this.s.chat.status !== 'idle')
      throw Error('请准备启动器并结束现有会话。')
    if (
      !a.host ||
      a.host !== this.s.client.host ||
      typeof a.fullAccess !== 'boolean' ||
      !safeModel(a.model)
    )
      throw Error('请核对中心、模型和权限。')
    const { workspacePath: path, workspaceId: id, fullAccess, model } = a
    const blocked = this.s.native.blocked
    if (
      blocked &&
      blocked !== path &&
      (ticket === undefined ||
        (!this.svc.directChat && !this.automation.rules.some((r) => !r.id || r.path === blocked)))
    )
      throw Error('请先恢复上一个项目的本地 Codex。')
    const ensureCurrent = async (isCurrent: () => boolean, run: () => void) => {
      try {
        const w = await this.svc.focus()
        if (
          this.closed ||
          this.lease !== lease ||
          session !== this.conversation ||
          !w ||
          w.id !== id ||
          usableRoot(w.path) !== path ||
          this.s.workspace?.path !== path ||
          this.s.workspace.id !== id
        )
          throw Error()
      } catch {
        if (isCurrent()) lease.close('原生会话的设备或项目已变化，请重新授权。')
        throw Error('原生会话已失效。')
      }
      if (!isCurrent() || this.s.updates.status === 'installing') throw Error('窗口已断开。')
      run()
    }
    const agent = a.agent
    const { agy, both, catalog, second, combined, providers, windows } = await nativeCatalog(
      session,
      a,
      () =>
        !this.closed &&
        session === this.conversation &&
        this.s.workspace?.id === id &&
        this.s.workspace.path === path &&
        (ticket === undefined || ticket === this.autoTicket)
    )
    if (ticket !== undefined && ticket !== this.autoTicket) return
    if (
      this.closed ||
      this.conversation !== session ||
      this.lease ||
      this.s.workspace?.id !== id ||
      this.s.workspace.path !== path
    )
      throw Error('读取模型期间项目或中心已变化，请重新授权。')
    const showModel = (id: string) => {
      const state = this.s.native
      state.model = id
      delete state.modelLabel
      if (!this.svc.directChat || !windows) return
      const provider = state.agy ? 'antigravity' : (state.agent ?? 'codex')
      const source = provider === 'antigravity' ? (second ?? catalog) : windows[provider]
      const row = windowModels(provider, source, model).find((row) => row.model === id)
      if (row) state.modelLabel = row.displayName
    }
    const lease: NativeLease = new NativeLease(this.installed.directory, {
      ...(agy ? { agyVersion: verifiedAgy, agyCatalog: second } : {}),
      catalog,
      combined,
      ...(this.svc.directChat ? { windows } : {}),
      workspace: path,
      fullAccess,
      model,
      rejected: (reason) => {
        if (this.lease !== lease) return
        this.s.error = reason
        this.update()
      },
      ...(continuous
        ? {
            continuous: {
              canReplace: () =>
                this.lease === lease &&
                this.s.chat.status === 'ready' &&
                !this.s.chat.approval &&
                !this.closed,
              release: () => {
                if (this.lease !== lease) return
                session.stop()
                this.s.native = {
                  ...this.nativeGrant!,
                  grantId: randomUUID(),
                  fullAccess: lease.fullAccess
                }
                if (this.refreshAfterSession)
                  queueMicrotask(() => {
                    if (this.lease === lease && !lease.claimed) this.prepareDirect()
                  })
                this.update()
              }
            }
          }
        : {}),
      start: (requestedModel, isCurrent, launchAgy, provider, reviewOnly) =>
        ensureCurrent(isCurrent, () => {
          this.s.error = ''
          this.s.native.status = 'active'
          this.s.native.grantId = randomUUID()
          this.s.native.expires = 0
          if (both) this.s.native.agy = launchAgy
          const selected = extraAgent(provider) ? provider : agent
          if (selected) this.s.native.agent = selected
          else delete this.s.native.agent
          showModel(requestedModel)
          session.start(path, requestedModel, lease.fullAccess && !reviewOnly, true, launchAgy, selected)
        }),
      send: (text, effort, nextModel, isCurrent) =>
        ensureCurrent(isCurrent, () => {
          session.send(text, effort, nextModel)
          if (catalog) {
            if (nextModel && this.s.native.model !== nextModel) {
              showModel(nextModel)
              delete this.s.native.effort
            }
            if (effort) this.s.native.effort = effort
          }
        }),
      cancel: () => {
        if (this.lease === lease) session.cancel()
      },
      release: (reason) => {
        if (this.lease !== lease) return
        this.lease = undefined
        this.nativeGrant = undefined
        this.s.native = { ...initialState().native, command: this.installed?.command || '' }
        try {
          this.syncNativeProtection()
        } catch {
          this.s.native.blocked = path
        }
        if (this.s.chat.status !== 'idle' && session === this.conversation) session.stop()
        if (reason) this.s.error = reason
        this.update()
        if (reason && this.svc.directChat) this.retryDirect()
      }
    })
    this.lease = lease
    try {
      const expires = await lease.listen()
      if (this.lease !== lease || this.closed || (ticket !== undefined && ticket !== this.autoTicket)) {
        lease.close()
        return
      }
      // 本机端口和启动器路由均已就绪，此时才能提示用户新建原生窗口。
      this.nativeGrant = {
        command: this.installed.command,
        status: 'armed',
        ...(providers ? { providers } : {}),
        ...(agent ? { agent } : {}),
        ...(agy ? { agy: true } : {}),
        ...(both ? { both: true } : {}),
        automatic: continuous,
        expires: continuous ? 0 : expires,
        fullAccess,
        path,
        model
      }
      this.s.native = { ...this.nativeGrant, grantId: randomUUID() }
      this.s.error = ''
      if (continuous && ticket === undefined) {
        await this.remember(
          withRule(this.automation, {
            ...(providers
              ? { providers: [...providers] }
              : {
                  ...(agent ? { agent } : {}),
                  ...(both ? { both: true } : {}),
                  ...(agy ? { agy: true } : {})
                }),
            id: a.remember === 'all' ? '' : id,
            path: a.remember === 'all' ? '' : path,
            model,
            fullAccess
          })
        )
      }
    } catch (e) {
      lease.close()
      throw e
    }
  }
  private async changeAccess(a: Extract<Action, { type: 'setFullAccess' }>) {
    const { fullAccess, grantId } = a
    const session = this.active()
    const lease = this.lease
    const w = this.s.workspace
    const current = () => {
      const grant = this.s.native
      return (
        !!grantId &&
        grant.grantId === grantId &&
        grant.fullAccess !== fullAccess &&
        session === this.conversation &&
        lease === this.lease &&
        !this.closed &&
        !!w &&
        this.s.workspace?.id === w.id &&
        this.s.workspace.path === w.path &&
        grant.path === w.path &&
        !!this.nativeGrant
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
      throw Error('授权已变化，请刷新后重试。')
    this.changingAccess = true
    this.updater?.idleChanged()
    try {
      // 升权前重新核对实际项目。降权不能等待宿主查询或偏好写入。
      if (fullAccess) {
        await this.focus(true)
        if (!current()) throw Error('授权或项目已变化，请核对后重试。')
      }
      const rule = lease.automatic ? matchRule(this.automation, w) : undefined
      if (
        lease.automatic &&
        ((!rule && !this.svc.directChat) || this.automation.pin !== this.client?.id)
      ) {
        lease.close()
        throw Error('原自动授权已失效，请重新授权。')
      }
      const apply = () => {
        const expires = lease.changeAccess(fullAccess)
        if (this.s.chat.status !== 'idle') session.stop()
        this.s.native = { ...this.nativeGrant!, expires, fullAccess, grantId: randomUUID() }
        this.update()
      }
      if (!rule && !this.svc.directChat) return apply()
      const previous = this.automation
      // 保留原授权的项目范围和服务列表。只修改当前生效的那一条规则。
      const next = this.svc.directChat
        ? withRule(previous, {
            id: rule && !rule.id ? '' : w.id,
            path: rule && !rule.id ? '' : w.path,
            providers: [...this.s.native.providers!],
            model: '',
            fullAccess
          })
        : {
            ...previous,
            rules: previous.rules.map((r) => (r === rule ? { ...r, fullAccess } : r))
          }
      if (!fullAccess) {
        this.automation = next
        try {
          apply()
        } finally {
          try {
            await this.save()
          } catch {
            throw Error('本次已关闭完全访问，保存失败。重启前请重新保存授权。')
          }
        }
        return
      }
      try {
        await this.remember(next)
        if (!current() || this.automation !== next) throw Error('授权或连接已变化，未开启完全访问。')
        apply()
      } catch (error) {
        // 保存期间切换项目、重新配对或撤销时，不能让迟到的操作恢复旧授权。
        if (this.automation === next) {
          this.automation = previous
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
    // 连接设置可能仍在等某个目录超时。先中止请求，再按顺序恢复命令。
    if (
      this.svc.directChat &&
      (action.type === 'disconnect' || action.type === 'forget') &&
      this.s.client.configuring
    )
      this.disconnect()
    if (action.type === 'setFullAccess' && action.fullAccess === false && !this.arming) {
      this.s.error = ''
      try {
        await this.changeAccess(action)
      } catch (e) {
        this.s.error = friendly(e)
      }
      this.update()
      return this.snapshot()
    }
    // 撤销优先于正在等待宿主查询的动作，先关闭执行器。
    if (action.type === 'clearRemembered' || (action.type === 'stopChat' && this.lease?.automatic)) {
      this.autoTicket++
      this.s.error = ''
      const rule = matchRule(this.automation, this.s.workspace)
      this.automation = {
        ...this.automation,
        rules: action.type === 'clearRemembered' ? [] : this.automation.rules.filter((r) => r !== rule)
      }
      if (this.lease?.automatic) this.lease.close()
      try {
        await this.save()
      } catch {
        this.s.error = '已在本次运行中关闭，设置保存失败。请重试清除自动授权。'
      }
      this.update()
      return this.snapshot()
    }
    if (action.type === 'stopChat' && this.lease) {
      this.s.error = ''
      this.lease.close()
      return this.snapshot()
    }
    if (action.type === 'stopChat' && (this.s.chat.fullAccess || this.changingAccess)) {
      this.s.error = ''
      this.conversation?.stop()
      return this.snapshot()
    }
    const bind = action.type === 'configureCommands' || action.type === 'armNative'
    const bound = this.conversation
    const route = this.lease
    const chat = this.s.chat
    const doOne = this.queue.then(async () => {
      if (this.closed) throw Error('插件正在停止。')
      this.s.error = ''
      try {
        if (bind && (bound !== this.conversation || chat !== this.s.chat || route !== this.lease))
          throw Error('会话已变化，请重新确认。')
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
        'armNative',
        'configureCommands',
        'restoreCommand',
        'setUsage',
        'setDeviceLimit',
        'setAutoUpdate',
        'setCodexPool',
        'setProfilePool'
      ].includes(a.type)
    )
      throw Error('更新安装中，请等待插件重载。')
    if (
      ['startHost', 'pair', 'reconnect', 'prepareNative', 'configureCommands', 'armNative'].includes(
        a.type
      ) &&
      this.s.runtime.status !== 'ready'
    )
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
        if (this.svc.directChat && !this.lease?.claimed) this.prepareDirect()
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
      case 'restoreNativeLocal':
        if (this.lease || !this.installed || !this.s.native.blocked) throw Error('请先结束原生会话。')
        this.syncNativeProtection(true)
        this.autoArm()
        break
      case 'configureCommands':
      case 'restoreCommand':
        await this.changeCommand(a)
        break
      case 'prepareNative':
        if (this.lease) throw Error('请先结束原生会话。')
        this.prepareNative()
        await this.save()
        break
      case 'setFullAccess':
        await this.changeAccess(a)
        break
      case 'armNative': {
        if (this.lease) throw Error('请先撤销原生会话授权。')
        const session = this.active()
        await this.focus(true)
        if (
          !this.s.workspace ||
          this.s.workspace.id !== a.workspaceId ||
          this.s.workspace.path !== a.workspacePath
        )
          throw Error('工作区或目录已变更，请重新确认当前本机目录。')
        if (
          session !== this.conversation ||
          (a.fullAccess === true && (!a.host || a.host !== this.s.client.host))
        )
          throw Error('设备连接已变化，请核对中心后重新授权。')
        await this.armNative(a, session)
        break
      }
      case 'approve':
        if (a.accept) await this.focus(true)
        this.active().approve(a.id, a.accept === true)
        break
      case 'cancel':
        this.active().cancel()
        break
      case 'stopChat':
        this.active().stop()
        break
      default:
        throw Error('不支持此操作。')
    }
  }
  private async restoreOnDisable() {
    const { commandSettings, isDisabled } = this.svc
    if (!commandSettings || !isDisabled || (!this.commands.pending && !this.configuring)) return
    if (!(await isDisabled())) return
    if (this.configuring) await this.queue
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
    await this.preparing
    await this.saveQueue
    await this.hub.stop()
    this.usage.close()
    await restore
  }
}
