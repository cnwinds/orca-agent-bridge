import { randomUUID } from 'node:crypto'
import { catalogCode, fault, type Diagnostics, type Code } from './diagnostics.ts'
import { verifiedAgy } from '../antigravity/catalog.ts'
import { record, safeModel, safeId } from './center.ts'
import type { UpdateClient } from '../update/channel.ts'
import { versionPattern } from '../update/device.ts'
import type { Link } from './transport.ts'
import { provider, denied } from './access.ts'
import { Conversation, serviceFlag, type ConversationOptions } from './conversation.ts'
import type { State, Provider } from '../protocol.ts'
import { cleanCatalog, type ModelCatalog } from './models.ts'
import { readUsage } from './own-usage.ts'

type ClientOptions = {
  diagnostics?: Diagnostics
  link: Link
  state: State
  binary: string
  runtimeError?: string
  changed: () => void
  updates?: UpdateClient
  secondaryVersion?: string
  hostRenamed?: (name: unknown) => void
  permissionsChanged?: () => void
}

// 工作机与中心的一条连接：设备权限、模型目录、更新，以及同时进行的多个会话。
export class CenterClient {
  // 中心允许同时进行的会话数。旧版中心不公布，只能逐个使用。
  limit = 1
  // 中心支持图片、长文本、恢复会话和子任务状态。
  chat = false
  private readonly options: ClientOptions
  private readonly sessions = new Map<string, Conversation>()
  private readonly forwarding = new Map<string, (packet: Record<string, unknown> | null) => void>()
  private ownUsage = false
  private hasAgy = false
  private controls = false
  private reportedVersion = false
  private featuresReady?: () => void
  private forgetting?: { id: string; finish: (done: boolean) => void }
  private probe?: { id: string; finish: (data?: unknown, packet?: Record<string, unknown>) => void }
  private stopped = false

  constructor(options: ClientOptions) {
    this.options = options
    delete options.state.client.agents
    options.state.sessions = []
    options.link.onMessage((packet) => this.receive(packet))
  }
  // 旧版中心在会话进行中不能读取目录，读取目录时也不能启动会话。
  get concurrent() {
    return this.limit > 1
  }
  refreshUsage() {
    if (this.ownUsage && !this.stopped) this.options.link.send({ kind: 'getUsage', sid: randomUUID() })
  }
  // 为下游会话单独分配编号。只有会话数据经此通道，不创建本机执行器。
  forward(service: Provider, receive: (packet: Record<string, unknown> | null) => void) {
    this.checkAccess(service)
    if (this.stopped) throw fault('CONNECTION_LOST')
    if (!this.options.state.client.canRelay) throw fault('ACCESS_DENIED')
    if (!this.concurrent || this.forwarding.size + this.sessions.size >= this.limit)
      throw fault('SESSION_LIMIT')
    const sid = randomUUID()
    this.forwarding.set(sid, receive)
    const send = (packet: Record<string, unknown>) => {
      if (this.stopped || !this.forwarding.has(sid) || !this.options.state.client.canRelay)
        throw Error(denied)
      this.options.link.send({ ...packet, sid })
    }
    return {
      send,
      close: () => {
        if (!this.forwarding.delete(sid) || this.stopped) return
        try {
          this.options.link.send({ kind: 'stop', sid })
        } catch {
          /* 连接已结束 */
        }
      }
    }
  }
  private checkAccess(id: Provider) {
    const offered = this.options.state.client.agents
    if (!offered) throw Error('中心尚未返回设备权限，请等待同步或检查连接。')
    if (!offered.includes(id) || (id === 'antigravity' && !this.hasAgy)) throw Error(denied)
  }
  async nativeProviders() {
    // 重连后自动接入可能先于权限公告。超时也不能以旧协议绕过授权。
    if (!this.controls && !this.stopped) {
      if (this.featuresReady) throw Error('正在等中心返回模型支持信息。')
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          this.featuresReady = undefined
          resolve()
        }
        const timer = setTimeout(finish, 1500)
        this.featuresReady = finish
      })
    }
    const { agents } = this.options.state.client
    if (this.stopped || !this.controls || !agents) throw Error('请先连接中心并等待设备授权。')
    return [...agents]
  }
  async nativeModels(service: Provider): Promise<ModelCatalog> {
    if (!this.controls) await this.nativeProviders()
    this.checkAccess(service)
    const agy = service === 'antigravity'
    const agent = agy || service === 'codex' ? undefined : service
    if (this.stopped) throw fault('CONNECTION_LOST')
    if (this.probe) throw Error('本机正在同步中心模型，请等待同步完成。')
    if (this.sessions.size && !this.concurrent)
      throw Error('当前中心不支持会话期间读取模型，请先结束现有会话。')
    return new Promise((resolve, reject) => {
      const id = randomUUID()
      const trace = this.options.diagnostics?.begin('work', 'catalog', { agent: service })
      const finish = (data?: unknown, packet?: Record<string, unknown>, local?: Code) => {
        if (this.probe?.id !== id) return
        this.probe = undefined
        clearTimeout(timer)
        const fail = (code: Code) => {
          trace?.fail(code)
          reject(fault(code))
        }
        if (!packet) return fail(local ?? 'CONNECTION_LOST')
        if (packet.error !== undefined) {
          const d = packet.diagnostic
          if (trace && record(d) && d.ref === trace.ref && catalogCode(d.code)) return fail(d.code)
          // 兼容未附带诊断编号的旧中心，只识别已知的固定提示。
          if (packet.error === denied) return fail('ACCESS_DENIED')
          if (packet.error === '中心正在处理其他请求。') return fail('CATALOG_BUSY')
          return fail('CATALOG_FAILED')
        }
        if (
          packet.agent !== agent ||
          (agy ? packet.agy !== true || packet.version !== verifiedAgy : packet.agy === true)
        )
          return fail('PROTOCOL_INVALID')
        try {
          this.checkAccess(service)
        } catch {
          return fail('ACCESS_REVOKED')
        }
        try {
          resolve(cleanCatalog(data))
        } catch {
          fail('CATALOG_INVALID')
        }
      }
      const timer = setTimeout(
        () => finish(undefined, undefined, 'CATALOG_TIMEOUT'),
        // Codex 先读取账号（最多两次 8 秒），再探测模型（每批最多 8 秒）。
        agy ? 22000 : 35000
      )
      this.probe = { id, finish }
      try {
        this.options.link.send({
          kind: 'nativeModels',
          sid: id,
          ...serviceFlag(service),
          ...(trace && { ref: trace.ref })
        })
      } catch {
        finish()
      }
    })
  }
  private receive(packet: unknown) {
    if (!record(packet) || this.stopped) return
    const { state, updates, changed, permissionsChanged } = this.options
    if (packet.kind === 'hostName') return this.options.hostRenamed?.(packet.name)
    if (packet.kind === 'ownUsage') {
      state.client.usage = readUsage(packet) ?? 'error'
      changed()
      return
    }
    if (packet.kind === 'nativeFeatures' && packet.version === 1) {
      if (!this.controls || packet.policyOnly !== true) {
        this.controls = true
        if (!this.ownUsage && packet.ownUsage === 1) {
          this.ownUsage = true
          this.refreshUsage()
        }
        state.client.canRelay = packet.canRelay === true
        this.hasAgy = packet.agy === true
        this.chat = packet.chat === 1
        const { sessions } = packet
        this.limit =
          typeof sessions === 'number' && Number.isInteger(sessions)
            ? Math.min(Math.max(sessions, 1), 32)
            : 1
        if (Array.isArray(packet.agents)) {
          state.client.agents = [...new Set(packet.agents.filter(provider))].filter(
            (id) => id !== 'antigravity' || this.hasAgy
          )
        } else delete state.client.agents
        changed()
        this.featuresReady?.()
        permissionsChanged?.()
      }
      if (updates) {
        updates.offer(
          packet.autoUpdate === false ? packet.managedRelease : packet.release,
          packet.deviceUpdates === 1,
          packet.autoUpdate,
          packet.centerPackage === true
        )
      } else if (packet.deviceUpdates === 1 && !this.reportedVersion) {
        // 未提供安装器的宿主仍可上报版本，不接收安装指令。
        const version = this.options.secondaryVersion
        if (version && versionPattern.test(version)) {
          this.reportedVersion = true
          this.options.link.send({
            kind: 'deviceStatus',
            sid: randomUUID(),
            version,
            enabled: false,
            managed: false,
            status: 'idle',
            percent: 0
          })
        }
      }
      return
    }
    if (packet.kind === 'requestUpdate') {
      if (safeId(packet.sid)) updates?.request(packet.current, packet.target, packet.sid)
      return
    }
    if (packet.kind === 'releasePart') return updates?.receive(packet)
    if (packet.kind === 'nativeModels' && this.probe && packet.sid === this.probe.id)
      return this.probe.finish(packet.catalog, packet)
    if (packet.kind === 'forgotten' && this.forgetting && packet.sid === this.forgetting.id)
      return this.forgetting.finish(packet.done === true)
    // 已结束的会话可能还有迟到的消息，忽略即可。
    if (typeof packet.sid === 'string') {
      const receiver = this.forwarding.get(packet.sid)
      if (receiver) return receiver(packet)
      this.sessions.get(packet.sid)?.receive(packet)
    }
  }
  // 请中心删除为这台电脑保存的 Codex 会话。返回是否已全部删除。
  forget(): Promise<boolean> {
    if (this.stopped || this.forgetting) return Promise.resolve(false)
    // 旧版中心不保存会话。
    if (!this.chat) return Promise.resolve(true)
    return new Promise((resolve) => {
      const id = randomUUID()
      const finish = (done: boolean) => {
        clearTimeout(timer)
        this.forgetting = undefined
        resolve(done)
      }
      const timer = setTimeout(() => finish(false), 60000)
      this.forgetting = { id, finish }
      try {
        this.options.link.send({ kind: 'forget', sid: id })
      } catch {
        finish(false)
      }
    })
  }
  open(options: Omit<ConversationOptions, 'chat'>): Conversation {
    if (this.stopped) throw Error('与中心的连接已断开。')
    // 由用户决定结束哪一个，不自行关闭空闲会话。
    if (this.sessions.size + this.forwarding.size >= this.limit)
      throw Error(
        '该中心同时最多保留 ' + this.limit + ' 个会话，请先结束现有会话，例如关闭不用的 Pi Chat 窗口。'
      )
    if (!safeModel(options.model)) throw Error('请选择有效的模型。')
    this.checkAccess(options.agent)
    const source = this.options
    const { state, link, changed } = source
    const session: Conversation = new Conversation(
      {
        ...options,
        chat: this.chat,
        diagnostics: this.options.diagnostics,
        ended: (reason) => {
          state.error = reason
          options.ended(reason)
        }
      },
      {
        get binary() {
          return source.binary
        },
        get runtimeError() {
          return source.runtimeError
        },
        changed,
        send: (packet) => link.send(packet),
        backlog: () => link.backlog?.() ?? 0,
        closed: () => {
          this.sessions.delete(session.view.id)
          state.sessions = state.sessions.filter((view) => view !== session.view)
          changed()
        }
      }
    )
    this.sessions.set(session.view.id, session)
    state.sessions.push(session.view)
    session.start()
    changed()
    return session
  }
  disconnected() {
    this.options.diagnostics?.begin('work', 'connect').fail('CONNECTION_LOST', { stoppedBy: 'peer' })
    for (const s of this.sessions.values()) s.disconnected()
  }
  dispose() {
    this.stopped = true
    for (const receive of [...this.forwarding.values()]) receive(null)
    this.forwarding.clear()
    this.featuresReady?.()
    this.probe?.finish()
    this.forgetting?.finish(false)
    for (const session of [...this.sessions.values()]) session.stop()
  }
}
