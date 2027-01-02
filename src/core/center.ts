import { WebSocketServer, WebSocket } from 'ws'
import { mkdtempSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { executorPacket } from './tool-diagnostic.ts'
import { join, win32, posix } from 'node:path'
import { tmpdir } from 'node:os'
import { fresh, type Usage } from './usage.ts'
import { watchUsage } from './own-usage.ts'
import { readCounts, type RelayDirectory, type RelaySession } from './relay.ts'
import { codexEmailOwner, type QuotaSnapshot, type Meter } from './meter.ts'
import type { Link } from './transport.ts'
import { AntigravitySession } from '../antigravity/session.ts'
import { agyCatalog, verifiedAgy } from '../antigravity/catalog.ts'
import { CodexError, CodexLoginRequired, CodexSession } from './codex.ts'
import type { CodexEvent, AgentSession } from './api.ts'
import { deviceUpdates } from '../update/device.ts'
import { publishRelease } from '../update/channel.ts'
import { newer } from '../update/release.ts'
import { cleanEnv } from './platform.ts'
import type { AccountRow } from '../native/orca-accounts.ts'
import type { ProfilePool, ProfileLease } from './profile-pool.ts'
import { codexQuotaKey, type AccountLease, type CodexPool } from './codex-pool.ts'
import { isRelay, safeModel, safeEffort, type ModelCatalog } from './models.ts'
import { contextLimit, fits, fitsSteer, isImage, textLimit, type Extra, type Image } from './input.ts'
import { Threads, type SavedThread } from './threads.ts'
import {
  type Diagnostics,
  type Trace,
  type Code,
  validRef,
  Fault,
  messages,
  catalogCode,
  fault
} from './diagnostics.ts'
import { RuntimeError, systemCode } from './runtime-io.ts'
import type { Maintenance } from './maintenance.ts'

export type Runtime = {
  maintenance?: Maintenance
  ensureCli?: (agent: Provider) => Promise<void>
  cliSessions?: Set<string>
  relay?: RelayDirectory
  diagnostics?: Diagnostics
  threads?: Threads
  usage?: Usage
  codexPool?: CodexPool
  profilePools?: Partial<Record<ProfileAgent, ProfilePool>>
  adapters?: Partial<Record<ExtraAgent, TextAgent>>
  pluginDir?: string
  binary: string
  lab?: { env: NodeJS.ProcessEnv; endpoint: string }
}
// 一台工作机同时进行的会话上限。旧版工作机不看这个值，仍只使用一个会话。
export const sessionLimit = 8
export const safeId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)
export { safeModel } from './models.ts'
export function validPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length < 4096 &&
    !/[\0-\x1f]|^[\\/]{2}/.test(path) &&
    (win32.isAbsolute(path) || posix.isAbsolute(path))
  )
}
export function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

import type { Provider, ExtraAgent, ProfileAgent } from '../protocol.ts'
import { allows, denied, extraAgent, providers, restrict } from './access.ts'
import { TextSession } from '../agents/session.ts'
import { cursor } from '../agents/cursor.ts'
import { createDsh } from '../agents/dsh.ts'
import { createClaude } from '../agents/claude.ts'
import { createOpenCode } from '../agents/opencode.ts'
import { createKiro } from '../agents/kiro.ts'
import { createTextApi } from '../agents/text-api.ts'
import { pi } from '../agents/pi.ts'
import { AgentError, type TextAgent } from '../agents/types.ts'

function adapter(config: Runtime, id: ExtraAgent): TextAgent {
  const configured = config.adapters?.[id]
  if (configured) return configured
  switch (id) {
    case 'cursor':
      return cursor
    case 'pi':
      return pi
    case 'dsh':
      return createDsh()
    case 'claude':
      return createClaude()
    case 'opencode':
      return createOpenCode()
    case 'kiro':
      return createKiro()
    case 'kimi':
    case 'gemini':
      return createTextApi(id)
    default:
      throw Error('中心未配置该智能体。')
  }
}

function poolFor(config: Runtime, id: Provider) {
  if (id === 'codex') return config.codexPool
  if (id === 'cursor' || id === 'pi') return config.profilePools?.[id]
}

export function catalogFailure(error: unknown): Code {
  if (error instanceof CodexLoginRequired) return 'AUTH_FAILED'
  if (error instanceof RuntimeError) return 'CENTER_RUNTIME_FAILED'
  const code =
    error instanceof Fault ? error.code : error instanceof AgentError ? error.diagnostic : undefined
  if (catalogCode(code)) return code === 'TIMEOUT' ? 'CATALOG_TIMEOUT' : code
  if (error instanceof Error && error.message === denied) return 'ACCESS_DENIED'
  return 'CATALOG_FAILED'
}

// 跨设备只传递桥内生成的提示。系统错误、子进程输出和服务端原文可能含私有数据。
function sessionFailure(e: unknown, fallback: 'SESSION_FAILED' | 'REQUEST_FAILED'): [string, Code] {
  if (e instanceof Fault) return [e.message, e.code]
  if (e instanceof AgentError) return [e.message, e.diagnostic ?? fallback]
  if (e instanceof CodexLoginRequired) return [messages.AUTH_FAILED, 'AUTH_FAILED']
  if (e instanceof CodexError) return [e.message, fallback]
  if (e instanceof RuntimeError) return [messages.CENTER_RUNTIME_FAILED, 'CENTER_RUNTIME_FAILED']
  if (e instanceof Error && e.message === denied) return [denied, 'ACCESS_DENIED']
  return [messages[fallback], fallback]
}

export async function hostCatalog(
  config: Runtime,
  id: Provider,
  signal: AbortSignal
): Promise<ModelCatalog> {
  signal.throwIfAborted()
  await config.ensureCli?.(id)
  signal.throwIfAborted()
  const pool = poolFor(config, id)
  if (pool?.enabled) return pool.catalog(signal)
  if (extraAgent(id)) return adapter(config, id).models(signal)
  if (id === 'antigravity') return agyCatalog(signal)
  const selected = await config.codexPool?.defaultLogin(signal)
  return codexCatalog(config, signal, selected?.account).catch((error) => {
    throw loginFailure(error, selected?.failure)
  })
}

// Orca 查询失败仍允许系统登录。系统也未登录时，不能据此判断 Orca 中没有账号。
function loginFailure(error: unknown, failure?: Fault) {
  return failure && error instanceof CodexLoginRequired ? failure : error
}

function codexDirectory(prefix: string) {
  try {
    return mkdtempSync(join(tmpdir(), prefix))
  } catch (error) {
    throw fault('CODEX_DIRECTORY', { systemCode: systemCode(error) })
  }
}

function login(config: Runtime, row?: Pick<AccountRow, 'home' | 'email'>) {
  const base = config.lab?.env ?? cleanEnv()
  return {
    env: row?.home ? { ...base, CODEX_HOME: row.home } : base,
    ...(row && { expectedEmail: row.email }),
    testEndpoint: config.lab?.endpoint
  }
}
// 删除为这台工作机保存的全部 Codex 会话。返回是否已全部删除。
export async function forgetThreads(config: Runtime, device: string) {
  const { threads } = config
  if (!threads) return true
  if (threads.ofDevice(device).length) await config.ensureCli?.('codex')
  const homes = new Map<string, string[]>()
  for (const { id, home } of threads.ofDevice(device))
    if (await threads.claim(id)) homes.set(home, [...(homes.get(home) ?? []), id])
  for (const [home, ids] of homes) {
    const dir = mkdtempSync(join(tmpdir(), 'device-forget-'))
    const { env } = login(config, home ? { home, email: '' } : undefined)
    const codex = new CodexSession({ catalogOnly: true, binary: config.binary, cwd: dir, env })
    try {
      threads.remove(await codex.forget(ids))
    } catch {
      /* 保留归属记录，下次再删。 */
    } finally {
      void rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }).catch(() => {})
    }
  }
  return !threads.ofDevice(device).length
}
export async function codexCatalog(config: Runtime, signal: AbortSignal, row?: AccountRow) {
  signal.throwIfAborted()
  const dir = codexDirectory('device-models-')
  const probe = new CodexSession({
    catalogOnly: true,
    binary: config.binary,
    cwd: dir,
    ...login(config, row)
  })
  const abort = () => probe.close()
  let expired = false
  const timer = setTimeout(() => {
    expired = true
    probe.close()
  }, 8000)
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await probe.models()
  } catch (error) {
    if (expired) throw fault('CATALOG_TIMEOUT', { stoppedBy: 'timeout' })
    signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    probe.close()
    void rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }).catch(() => {})
  }
}

// 保留旧版 agy 标志。未知服务和有歧义的组合不能落入默认 Codex。
function service(packet: Record<string, unknown>): Provider {
  if (packet.agy !== undefined && typeof packet.agy !== 'boolean') throw Error()
  if (packet.agent === undefined) return packet.agy === true ? 'antigravity' : 'codex'
  if (packet.agy === true || !extraAgent(packet.agent)) throw Error()
  return packet.agent
}
export function serveConnection(link: Link, runtime: Runtime) {
  // Claude 等适配器保留目录中已解析的模型 ID。目录和对话必须共用连接级实例，
  // 其他设备刷新目录不应使当前连接的模型失效。
  const threads = (runtime.threads ??= new Threads())
  const config: Runtime = {
    ...runtime,
    threads,
    adapters: { ...runtime.adapters },
    get binary() {
      return runtime.binary
    }
  }
  let lookup: { id: Provider; controller: AbortController } | undefined
  const cache = new Map<Provider, { at: number; value: ModelCatalog; revision?: number }>()
  function cached(id: Provider) {
    const entry = cache.get(id)
    return entry?.revision !== poolFor(config, id)?.revision ? undefined : entry
  }
  const sessions = new Map<string, Central | RelaySession>()
  const unregister = config.maintenance?.register(sessions)
  let closed = false
  const publisher = publishRelease(link, config.pluginDir)
  // 0.19.1 收完包才知道来源，Git 工作机会提示改装文件夹。先问版本，再开放自动更新。
  const checkVersion = newer(publisher.version, '0.19.1')
  let reported: { manualFolderOnly: boolean; canSwitchSource: boolean } | undefined
  const direct = (id: Provider) => !!link.access?.[id]?.length
  const forwarded = (id: Provider) => config.relay?.list(link, id) ?? []
  const allowed = (id: Provider) => direct(id) || !!forwarded(id).length
  function announce(policyOnly = false, legacyRequest = false) {
    const automatic = link.autoUpdate !== false && !reported?.manualFolderOnly
    const autoUpdate = automatic && (!checkVersion || !!reported)
    publisher.setAutoUpdate(automatic)
    updates.setAutoUpdate(automatic)
    link.send({
      kind: 'nativeFeatures',
      version: 1,
      // 0.9.1 及更早客户端只看 release。关闭自动更新时不向它们提供自动拉取入口。
      release: automatic || legacyRequest ? publisher.version : '',
      ...(!autoUpdate && { managedRelease: publisher.version }),
      autoUpdate,
      // 工作机声明支持后，手动和自动更新都由中心传包。旧版仍按原协议处理。
      ...(reported?.canSwitchSource && { centerPackage: true }),
      ...(policyOnly && { policyOnly: true }),
      deviceUpdates: 1,
      ...(config.usage && { ownUsage: 1 }),
      ...(link.canRelay && { canRelay: true }),
      sessions: sessionLimit,
      // 图片、长文本、恢复会话和子任务状态。
      chat: 1,
      ...(allowed('antigravity') ? { agy: true } : {}),
      agents: providers.filter(allowed)
    })
  }
  link.announce = announce
  // 授权收紧立即生效，只结束失去授权的会话。
  link.restricted = () => {
    for (const session of [...sessions.values()]) session.check()
  }
  const updates = deviceUpdates(
    link,
    publisher.version,
    (sid, managed) => {
      publisher.permit(sid, managed)
      if (!managed && link.autoUpdate === false) announce(true, true)
    },
    config.diagnostics
  )
  link.announce()
  let refreshUsage: (() => void) | undefined
  async function list(sid: string, id: Provider, ref?: unknown) {
    const trace = config.diagnostics?.begin('center', 'catalog', { agent: id }, link.id, ref)
    const reply = (fields: { catalog?: ModelCatalog; failure?: Code }, error?: unknown) => {
      if (closed) {
        trace?.fail(link.revoked ? 'ACCESS_REVOKED' : 'CONNECTION_LOST')
        return
      }
      const failure = !allowed(id) ? 'ACCESS_DENIED' : fields.failure
      if (failure) {
        const diagnostic = trace?.fail(failure, error instanceof Fault ? error.details : {})
        return link.send({
          kind: 'nativeModels',
          sid,
          ...(failure !== 'ACCESS_DENIED' && extraAgent(id) && { agent: id }),
          error: failure === 'ACCESS_DENIED' ? denied : messages[failure],
          ...(validRef(ref) && diagnostic && { diagnostic })
        })
      }
      link.send({
        kind: 'nativeModels',
        sid,
        ...(id === 'antigravity'
          ? { agy: true, version: verifiedAgy }
          : extraAgent(id)
            ? { agent: id }
            : {}),
        ...fields
      })
    }
    if (!allowed(id)) return reply({ failure: 'ACCESS_DENIED' })
    function combined(local?: ModelCatalog) {
      const relays = forwarded(id)
      if (!relays.length) return local
      const data = [...(local?.data.slice(0, 2000 - relays.length) ?? []), ...relays]
      return { ...local, data, model: local?.model ?? data[0].model }
    }
    if (!direct(id)) return reply({ catalog: combined() })
    if (lookup) return reply({ failure: 'CATALOG_BUSY' })
    const controller = new AbortController()
    lookup = { id, controller }
    try {
      let entry = cached(id)
      const pool = poolFor(config, id)
      // Orca 当前登录可能在连接期间切换，不能跨登录复用模型列表。
      if (!entry || Date.now() - entry.at > 60000 || pool?.enabled || (id === 'codex' && pool)) {
        const revision = pool?.revision
        if (extraAgent(id)) config.adapters![id] ??= adapter(config, id)
        const value = await hostCatalog(config, id, controller.signal)
        if (controller.signal.aborted || !allowed(id) || closed) throw Error(denied)
        if (revision !== pool?.revision) throw fault('POOL_CHANGED')
        cache.set(id, (entry = { value, at: Date.now(), revision }))
      }
      reply({ catalog: combined(restrict(entry.value, link.access?.[id])) })
    } catch (e) {
      if (forwarded(id).length) return reply({ catalog: combined() })
      reply({ failure: catalogFailure(e) }, e)
    } finally {
      lookup = undefined
    }
  }
  function stop(sid: string) {
    const session = sessions.get(sid)
    if (session) config.cliSessions?.delete(link.id + '/' + sid)
    sessions.delete(sid)
    session?.stop()
  }
  function stopAll() {
    for (const sid of [...sessions.keys()]) stop(sid)
  }
  link.onClose(() => {
    closed = true
    unregister?.()
    for (const session of sessions.values()) session.disconnected()
    lookup?.controller.abort()
    stopAll()
  })
  // 每个包各自成败，不影响同一连接上的其他会话。
  link.onMessage((packet) => {
    try {
      receive(packet)
    } catch {
      config.diagnostics?.begin('center', 'connect', {}, link.id).fail('PROTOCOL_INVALID')
    }
  })
  function receive(packet: unknown) {
    if (!record(packet) || !safeId(packet.sid)) throw Error()
    const sid = packet.sid
    if (packet.kind === 'getUsage') {
      if (!refreshUsage) refreshUsage = watchUsage(link, config.usage)
      else refreshUsage()
      return
    }
    if (packet.kind === 'deviceStatus') {
      const status = updates.report(packet)
      if (checkVersion && !reported && status) {
        reported = status
        if (link.autoUpdate !== false || status.canSwitchSource) announce(true)
      }
      return
    }
    if (publisher.serve(packet)) return
    if (packet.kind === 'nativeModels') {
      void list(sid, service(packet), packet.ref).catch(() => {})
      return
    }
    if (packet.kind === 'forget') {
      // 正在使用的会话不会被删除，工作机稍后会再次请求。
      void forgetThreads(config, link.id)
        .catch(() => false)
        .then((done) => link.send({ kind: 'forgotten', sid, done }))
        .catch(() => {})
      return
    }
    if (packet.kind === 'start') {
      if (sessions.has(sid)) throw Error()
      const { workspace, model: requested } = packet
      const trace = config.diagnostics?.begin(
        'center',
        'start',
        { fullAccess: packet.fullAccess === true },
        link.id,
        packet.ref
      )
      const refuse = (text = denied, code: Code = 'ACCESS_DENIED') => {
        const diagnostic = trace?.fail(code)
        link.send({
          kind: 'event',
          sid,
          event: { type: 'closed', text },
          ...(validRef(packet.ref) && diagnostic && { diagnostic })
        })
      }
      let id: Provider
      try {
        id = service(packet)
        if (!validPath(workspace) || !safeModel(requested)) throw Error()
      } catch {
        return refuse(messages.PROTOCOL_INVALID, 'PROTOCOL_INVALID')
      }
      trace?.note({ agent: id, model: requested })
      const rule = link.access?.[id]
      if (
        packet.relayed !== undefined &&
        (packet.relayed !== true ||
          !link.canRelay ||
          !requested ||
          packet.fullAccess !== false ||
          packet.nativeControls !== true ||
          packet.thread !== undefined)
      )
        return refuse()
      if (config.maintenance?.draining) return refuse(messages.CENTER_UPDATING, 'CENTER_UPDATING')
      if (sessions.size >= sessionLimit)
        return refuse(
          '这台工作机同时进行的会话已达 ' + sessionLimit + ' 个，请先结束其中一个。',
          'SESSION_LIMIT'
        )
      if (isRelay(requested)) {
        if (!config.relay || packet.relayed || !forwarded(id).some((row) => row.model === requested))
          return refuse()
        try {
          const route = config.relay.start(
            link,
            id,
            requested,
            sid,
            packet,
            config.usage,
            () => sessions.delete(sid),
            config.diagnostics,
            trace
          )
          sessions.set(sid, route)
        } catch (e) {
          if (e instanceof Fault && e.code === 'SESSION_LIMIT')
            return refuse('上游中心不支持并发或会话数已达上限。', e.code)
          if (
            (e instanceof Fault && e.code === 'ACCESS_DENIED') ||
            (e instanceof Error && e.message === denied)
          )
            return refuse()
          return refuse('无法向上游中心发起会话，请检查中转连接。', 'CONNECTION_LOST')
        }
        return
      }
      if (!rule || !direct(id)) return refuse()
      const entry = cached(id)
      if (id !== 'codex' && (!entry || packet.nativeControls !== true)) return refuse()
      let catalog: ModelCatalog | undefined
      if (entry) {
        try {
          catalog = restrict(entry.value, rule)
        } catch {
          return refuse()
        }
      }
      // 旧客户端的空模型也必须固定在授权范围内，不能交给中心的任意默认项。
      const model =
        requested ||
        (id === 'codex' && rule === '*' ? '' : catalog?.model || (rule === '*' ? '' : rule[0]))
      if (!allows(rule, model) || (id !== 'codex' && !catalog?.data.some((r) => r.model === model)))
        return refuse()
      const central = new Central(
        link,
        sid,
        id,
        () => stop(sid),
        config.diagnostics,
        trace,
        validRef(packet.ref),
        packet.relayed === true
      )
      sessions.set(sid, central)
      config.cliSessions?.add(link.id + '/' + sid)
      central
        .start(config, {
          workspace,
          model,
          fullAccess: packet.fullAccess === true,
          nativeControls: packet.nativeControls === true,
          steering: packet.steer === 1,
          liveEdits: !packet.relayed && packet.liveEdits === 1,
          tools: packet.tools === 2 ? 2 : undefined,
          chat: !packet.relayed && packet.chat === 1,
          thread: typeof packet.thread === 'string' ? packet.thread : undefined,
          catalog
        })
        .catch((e) => {
          if (e instanceof Fault) trace?.fail(e.code, { canContinue: false, ...e.details })
          if (e instanceof CodexLoginRequired)
            trace?.fail('AUTH_FAILED', { mode: 'codex', stage: 'auth', canContinue: false })
          central.fail(...sessionFailure(e, 'SESSION_FAILED'))
        })
      return
    }
    const session = sessions.get(sid)
    if (!session) return
    if (packet.kind === 'stop') return stop(sid)
    if (config.maintenance?.draining && !session.busy && packet.kind === 'prompt') {
      // 只拒绝这条新消息，会话留到中心实际停机。先前传来的图片一并作废。
      session.receive({ kind: 'cancel' })
      // 已就绪会话的上一个诊断编号已经结算。新请求单独记账，不能沿用旧编号。
      const code = 'CENTER_UPDATING'
      config.diagnostics
        ?.begin('center', 'model', { delivered: false }, link.id, packet.ref)
        .fail(code, { canContinue: true })
      return link.send({
        kind: 'event',
        sid,
        event: { type: 'failure', text: messages[code] },
        ...(validRef(packet.ref) && { diagnostic: { code, ref: packet.ref } })
      })
    }
    session.receive(packet)
  }
}

type CentralOptions = {
  steering: boolean
  liveEdits: boolean
  tools?: 2
  workspace: string
  model: string
  fullAccess: boolean
  nativeControls: boolean
  // 工作机支持恢复会话和子任务状态。
  chat: boolean
  // 要恢复的 Codex 会话。
  thread?: string
  catalog?: ModelCatalog
}
class Central {
  private diagnostics?: Diagnostics
  private fullAccess = false
  private trace?: Trace
  private shared = false
  readonly sid: string
  private link: Link
  private discard: () => void
  private server?: WebSocketServer
  private peer?: WebSocket
  private agent?: AgentSession
  private work?: AntigravitySession | TextSession
  readonly provider: Provider
  private selected = ''
  private dir?: string
  private ended = false
  private account?: AccountLease | ProfileLease
  private codexLogin?: Pick<AccountRow, 'email' | 'home'>
  private abort = new AbortController()
  private state: 'starting' | 'ready' | 'busy' = 'starting'
  private clientTurn?: string
  private steerReady = false
  private steering = ''
  private steers = new Set<string>()
  get busy() {
    return !this.ended && this.state !== 'ready'
  }
  private usage?: Usage
  private checking?: AbortController
  private quotaSnapshot?: QuotaSnapshot
  private ticket?: number
  private steps = 0
  private defaultEffort = ''
  private catalog?: ModelCatalog
  // 随下一条消息发送的图片。每张单独传送，避免一帧过大。
  private images: Image[] = []
  private relayed = false
  private round?: string
  private relaySteps?: number
  private report(id = this.ticket, round = this.round): Meter['usage'] {
    return (counts) => {
      this.usage?.note(id, this.link.id, counts)
      if (this.relayed && round && !this.ended && this.link.canRelay) {
        const safe = readCounts(counts)
        if (safe) this.link.send({ kind: 'relayUsage', sid: this.sid, round, counts: safe })
      }
    }
  }
  private meter(): Meter {
    return {
      beforeStep: () => {
        ++this.steps
        if (this.relaySteps && this.steps > this.relaySteps) throw Error('已达本轮调用上限。')
        this.usage?.beforeStep(this.ticket, this.link.id, this.steps)
      },
      usage: (counts) => this.report()(counts),
      bindUsage: () => this.report(),
      invalidateQuota: () => {
        this.quotaSnapshot = undefined
      },
      quota: (snapshot) => this.gotQuota(snapshot)
    }
  }
  private gotQuota(snapshot: QuotaSnapshot) {
    if (this.ended || !this.usage?.needsQuota) return
    this.quotaSnapshot = snapshot
    this.usage.quota(snapshot, codexEmailOwner(this.codexLogin?.email ?? ''))
  }
  private async quota() {
    if (!(this.agent instanceof CodexSession)) return
    const data = this.quotaSnapshot
    if (data && !data.denied && fresh(data, Date.now(), 60000)) return data
    const latest = await this.agent.readQuota()
    if (latest) this.gotQuota(latest)
    return latest
  }
  private settle(outcome: 'complete' | 'failure' | 'interrupted') {
    if (!this.ticket) return
    this.usage?.finish(this.ticket, this.link.id, outcome)
    this.ticket = undefined
  }
  private async dispatch(
    agent: AgentSession,
    text: string,
    effort: string | undefined,
    model: string | undefined,
    extra: Extra,
    turn?: string
  ) {
    const checking = (this.checking = new AbortController())
    const usage = this.usage
    const current = this.selected
    const allowed = () => !this.ended && allows(this.link.access?.[this.provider], current)
    try {
      this.steps = 0
      if (usage?.enabled) {
        const result = await usage.admit({
          device: this.link.id,
          agent: this.provider,
          model: current,
          effort: effort || this.defaultEffort,
          signal: checking.signal,
          allowed,
          quota: async () => {
            if (!usage.observing) return this.quota()
            // 仅统计时读额度与发消息并行。余额接口超时也不推迟本轮。
            void this.quota().catch(() => {})
            return this.quotaSnapshot
          },
          waiting: (seconds) => {
            if (!checking.signal.aborted)
              this.link.send({
                kind: 'event',
                sid: this.sid,
                event: { type: 'usageWait', seconds, text: '' }
              })
          }
        })
        if (checking.signal.aborted || this.ended || !allowed()) {
          result.releaseUnsent?.()
          if (!checking.signal.aborted) this.emit({ type: 'failure', text: denied }, 'ACCESS_DENIED')
          return
        }
        if (result.error) {
          this.trace?.fail('POLICY_LIMIT', { stoppedBy: 'policy', delivered: false, canContinue: true })
          return this.emit({ type: 'failure', text: result.error })
        }
        this.ticket = result.id
      }
      if (!allowed()) return this.emit({ type: 'failure', text: denied }, 'ACCESS_DENIED')
      this.checking = undefined
      if (this.work) await this.work.send(text, effort, model, extra, turn)
      else await agent.send(text, effort, model, extra)
    } catch (e) {
      if (e instanceof Fault) this.trace?.fail(e.code, e.details)
      if (checking.signal.aborted) return
      const [text, code] = sessionFailure(e, 'REQUEST_FAILED')
      this.emit({ type: 'failure', text }, code)
    } finally {
      if (this.checking === checking) this.checking = undefined
    }
  }
  private approval = ''
  private approvalTool = ''
  constructor(
    link: Link,
    sid: string,
    provider: Provider,
    discard: () => void,
    diagnostics?: Diagnostics,
    trace?: Trace,
    shared = false,
    relayed = false
  ) {
    this.relayed = relayed
    this.diagnostics = diagnostics
    this.trace = trace
    this.shared = shared
    this.provider = provider
    this.link = link
    this.sid = sid
    this.discard = discard
  }
  // 只给已协商的本轮发信号。模型接收前工作机不能回显这条用户消息。
  private signal(state: 'ready' | 'accepted' | 'deferred', id?: string) {
    if (!this.clientTurn || this.ended || this.state !== 'busy') return
    if (state === 'ready') this.steerReady = true
    this.send({
      kind: 'event',
      turn: this.clientTurn,
      event: { type: 'steering', state, id }
    })
  }
  // 连接已断开时由断开事件收尾。
  private send(packet: Record<string, unknown>) {
    try {
      this.link.send({ ...packet, sid: this.sid })
    } catch {
      this.trace?.warn('CONNECTION_LOST', { stage: 'transmit' })
    }
  }
  private steer(packet: Record<string, unknown>) {
    const { turn, id, text, images } = packet
    if (this.state !== 'busy' || !this.clientTurn || turn !== this.clientTurn) return
    if (!this.steerReady || !safeId(id) || this.steers.has(id) || this.steering) return
    // 插话没有交给模型时退回，由工作机改为排队。
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      !Array.isArray(images) ||
      !images.every(isImage) ||
      !fits(images) ||
      !fitsSteer(text, images)
    )
      return this.signal('deferred', id)
    const row = this.catalog?.data.find((r) => r.model === this.selected)
    if ((images.length && row && !row.images) || this.steers.size >= 128)
      return this.signal('deferred', id)
    this.steers.add(id)
    this.steering = id
    const accepted = () => {
      if (this.clientTurn !== turn || this.steering !== id) return
      this.steering = ''
      this.signal('accepted', id)
    }
    const deferred = () => {
      if (this.clientTurn !== turn || this.steering !== id) return
      this.steering = ''
      this.signal('deferred', id)
    }
    if (!this.agent?.steer?.(text, images, accepted, deferred)) deferred()
  }
  private emit(event: CodexEvent, failure?: Code) {
    if (this.ended) return
    // 旧工作机的 Codex 请求不带轮次编号，只能接收原来的临时提示。
    if (event.type === 'compaction' && !this.clientTurn) {
      if (event.phase !== 'started') return
      event = {
        type: 'tool',
        notice: true,
        text: 'Codex 正在压缩上下文。'
      }
    }
    if (event.type === 'closed' && !this.trace) {
      this.shared = false
      this.trace = this.diagnostics?.begin(
        'center',
        'close',
        { agent: this.provider, model: this.selected, fullAccess: this.fullAccess },
        this.link.id
      )
    }
    let diagnostic
    if (event.type === 'failure' || event.type === 'closed') {
      const code =
        failure ??
        (event.type === 'closed'
          ? 'SESSION_FAILED'
          : event.reason === 'usageLimitExceeded'
            ? 'USAGE_LIMIT'
            : 'REQUEST_FAILED')
      diagnostic = this.trace?.fail(code, { canContinue: event.type === 'failure' })
    }
    if (event.type === 'ready') {
      if (
        !allows(this.link.access?.[this.provider], event.model) ||
        (this.account && !this.account.catalog.data.some((r) => r.model === event.model))
      )
        return this.fail(denied, 'ACCESS_DENIED')
      this.selected = event.model
      this.defaultEffort = event.effort ?? ''
    }
    if (event.type === 'complete' || event.type === 'failure') this.settle(event.type)
    if (event.type === 'ready' || event.type === 'complete' || event.type === 'failure') {
      this.state = 'ready'
      this.steerReady = false
      this.steering = ''
      this.steers.clear()
      this.clientTurn = undefined
      this.approval = ''
    }
    if (event.type === 'approval' || event.type === 'edit') {
      this.approval = event.id
      this.approvalTool = event.type === 'edit' ? 'edit' : 'shell'
      this.trace?.step('approval', { tool: this.approvalTool })
    }
    if (event.type === 'ready' || event.type === 'complete' || event.type === 'failure')
      this.trace = undefined
    this.send({
      kind: 'event',
      event,
      ...((event.type === 'compaction' || event.type === 'responseWait') && { turn: this.clientTurn }),
      ...(this.shared && diagnostic && { diagnostic })
    })
    if (event.type === 'closed') this.discard()
  }
  check() {
    const rule = this.link.access?.[this.provider]
    // 模型在就绪时才确定并核对，此前只看是否仍可使用该智能体。
    const allowed =
      (this.selected ? allows(rule, this.selected) : !!rule) && (!this.relayed || this.link.canRelay)
    if (!allowed) this.fail(denied, 'ACCESS_REVOKED')
  }
  disconnected() {
    if (this.state !== 'ready')
      this.trace?.fail(this.link.revoked ? 'ACCESS_REVOKED' : 'CONNECTION_LOST', {
        stoppedBy: this.link.revoked ? 'policy' : 'peer'
      })
  }
  fail(reason: string, code?: Code) {
    this.emit({ type: 'closed', text: reason }, code)
  }
  async start(config: Runtime, options: CentralOptions) {
    if (config.ensureCli) {
      await config.ensureCli(this.provider)
      if (this.ended) return
    }
    const { workspace, fullAccess, nativeControls, chat, thread, tools } = options
    this.fullAccess = fullAccess
    const onSteerReady = options.steering ? () => this.signal('ready') : undefined
    let { model, catalog } = options
    this.usage = config.usage
    this.selected = model
    this.catalog = catalog
    const id = this.provider
    if (id !== 'codex') {
      if (!nativeControls || !catalog) throw Error(denied)
      const pool = id === 'pi' || id === 'cursor' ? config.profilePools?.[id] : undefined
      let selected: TextAgent | undefined
      if (pool?.enabled) {
        const revision = pool.revision
        const lease = await pool.acquire(model, this.abort.signal)
        if (this.ended || pool.revision !== revision || !allows(this.link.access?.[id], model)) {
          lease.release()
          if (pool.revision !== revision) throw fault('POOL_CHANGED')
          throw Error(denied)
        }
        this.account = lease
        selected = lease.adapter
        catalog = this.catalog = restrict(lease.catalog, this.link.access?.[id])
      }
      const options = {
        fullAccess,
        model,
        windows: win32.isAbsolute(workspace) && !posix.isAbsolute(workspace),
        emit: (e: CodexEvent) => this.emit(e),
        fatal: (reason: string) => this.fail(reason),
        trace: () => this.trace,
        tool: (data: Record<string, unknown>) => {
          if (this.ended || this.state !== 'busy') throw Error()
          this.link.send({ kind: 'agyTool', sid: this.sid, ...data })
        }
      }
      this.agent = this.work =
        id === 'antigravity'
          ? new AntigravitySession(options)
          : new TextSession({
              ...options,
              onSteerReady,
              workspace,
              tools,
              meter: this.meter(),
              catalog,
              adapter: selected ?? adapter(config, id)
            })
      await this.agent.start()
      return
    }
    const { threads } = config
    const owner = { device: this.link.id, workspace, full: fullAccess }
    let saved = chat && thread ? threads?.find(thread, owner) : undefined
    if (saved && !(await threads!.claim(saved.id))) saved = undefined
    const limitedAccount = saved?.limitedAccount
    if (this.ended) return
    const pool = config.codexPool
    const revision = pool?.revision
    let accountKey: string | undefined
    let lookupFailure: Fault | undefined
    if (pool?.enabled) {
      const eligible = (row: AccountRow) => this.usage?.eligible(row.email) ?? true
      // 只有登录、模型、设备限额均允许的候选项才参与选择。正常续聊优先原目录。
      const original = saved?.home
      const account = await pool.acquire(model, this.abort.signal, eligible, (row) =>
        limitedAccount ? codexQuotaKey(row) !== limitedAccount : (row.home ?? '') === original
      )
      if (this.ended || pool.revision !== revision || !allows(this.link.access?.codex, model)) {
        account.release()
        if (pool.revision !== revision) throw fault('POOL_CHANGED')
        throw Error(denied)
      }
      this.account = account
      this.codexLogin = account
      accountKey = codexQuotaKey(account)
      this.catalog = account.catalog
      model ||= account.catalog.model
    } else if (pool) {
      const selected = await pool.defaultLogin(this.abort.signal)
      this.codexLogin = selected.account
      lookupFailure = selected.failure
      if (pool.revision !== revision) throw fault('POOL_CHANGED')
      if (this.ended || !allows(this.link.access?.codex, model)) throw Error(denied)
    }
    const home = this.codexLogin?.home ?? ''
    if (saved?.home !== home) saved = undefined
    // 此临时端口只绑定回环，鉴权材料仅供中心的原生 Codex 进程使用。
    const token = randomBytes(32).toString('base64url')
    const server = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      maxPayload: 32 * 1024 * 1024,
      perMessageDeflate: false,
      verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) =>
        !this.ended && !this.peer && req.headers.authorization === 'Bearer ' + token
    })
    this.server = server
    server.on('connection', (peer) => {
      if (this.ended || this.peer) {
        peer.terminate()
        return
      }
      this.peer = peer
      peer.on('error', () => this.fail('中心执行通道出错。', 'EXECUTOR_FAILED'))
      peer.on('close', () => this.fail('中心执行通道已断开。', 'EXECUTOR_FAILED'))
      peer.on('message', (data) => {
        if (this.ended) return
        let request: unknown
        try {
          request = JSON.parse(data.toString())
          if (!record(request) || typeof request.method !== 'string') throw Error()
          executorPacket(this.trace, request, true)
          this.link.send({ kind: 'exec', sid: this.sid, request })
        } catch {
          // 无法转发的请求单独答复错误，执行通道继续使用。
          this.trace?.warn('PROTOCOL_INVALID', { stage: 'exec' })
          if (!record(request) || request.id === undefined) return
          const error = { code: -32600, message: 'The request could not be forwarded.' }
          peer.send(JSON.stringify({ id: request.id, error }))
        }
      })
    })
    server.on('error', () => this.fail('无法建立本地执行通道。', 'EXECUTOR_FAILED'))
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
      server.once('close', resolve)
    })
    if (this.ended) return
    if (pool?.revision !== revision) throw fault('POOL_CHANGED')
    if (!allows(this.link.access?.codex, model)) throw Error(denied)
    const address = server.address()
    if (!address || typeof address === 'string') throw fault('EXECUTOR_FAILED')
    this.dir = codexDirectory('device-session-')
    if (saved && !threads?.canResume(saved)) saved = undefined
    // thread/resume 不能更换动态工具。两端能力变化时仅重建受限线程，保留原记录。
    const liveEdits = options.liveEdits && !fullAccess
    const toolsChanged = !!saved && !fullAccess && (saved.liveEdits === true) !== liveEdits
    if (toolsChanged) saved = undefined
    let activeThread: SavedThread | undefined
    const codex = (this.agent = new CodexSession({
      binary: config.binary,
      endpoint: 'ws://127.0.0.1:' + address.port,
      token,
      environmentId: 'device-' + this.sid,
      cwd: this.dir,
      workspace,
      nativeControls,
      fullAccess,
      ...(liveEdits && {
        queryAccess: (id: string) => this.send({ kind: 'accessQuery', turn: this.clientTurn, id })
      }),
      persist: chat,
      onSteerReady,
      trace: () => this.trace,
      resume: saved?.id,
      model,
      ...login(config, this.codexLogin),
      meter: this.meter(),
      onLimited: () => {
        this.account?.limited()
        if (this.quotaSnapshot) this.gotQuota({ ...this.quotaSnapshot, at: Date.now(), denied: true })
        this.quotaSnapshot = undefined
      },
      emit: (e, failure) => {
        // 先登记归属再告知工作机，工作机记下的会话一定能在这里找到。
        if (e.type === 'ready' && e.thread) {
          activeThread = { ...owner, id: e.thread, home, at: Date.now() }
          if (liveEdits) activeThread.liveEdits = true
          threads?.put(activeThread)
          threads?.hold(e.thread, codex.exited)
          if (limitedAccount && accountKey && limitedAccount !== accountKey)
            return this.emit({ ...e, accountChanged: true })
          if (toolsChanged) return this.emit({ ...e, toolsChanged: true })
        }
        if (e.type === 'failure' && e.reason === 'usageLimitExceeded') {
          if (!accountKey || !activeThread) return this.emit({ type: 'failure', text: e.text })
          threads?.put({ ...activeThread, limitedAccount: accountKey, at: Date.now() })
          return this.emit({ ...e, text: e.text + '发送“继续”或补充要求，中心会尝试换用其他可用账号。' })
        }
        this.emit(e, failure)
      }
    }))
    if (saved) threads?.hold(saved.id, codex.exited)
    await codex.start().catch((error) => {
      throw loginFailure(error, lookupFailure)
    })
  }
  receive(packet: Record<string, unknown>) {
    if (this.ended) return
    try {
      this.accept(packet)
    } catch {
      // 只影响这一个包。未交给模型的消息按本轮失败答复，会话继续使用。
      if (packet.kind !== 'prompt' || this.state !== 'ready') return this.trace?.warn('PROTOCOL_INVALID')
      this.images = []
      this.emit({ type: 'failure', text: '消息未能通过核对，没有发送。' }, 'PROTOCOL_INVALID')
    }
  }
  private accept(packet: Record<string, unknown>) {
    if (packet.kind === 'steer') return this.steer(packet)
    if (packet.kind === 'agyResult' && this.work) {
      this.work.result(packet)
      return
    }
    if (packet.kind === 'result') {
      const msg = packet.data
      // 整个执行器链路不允许被当作 app-server 的 RPC 入口。
      if (!this.peer || !record(msg)) throw Error()
      if (
        'method' in msg &&
        (typeof msg.method !== 'string' ||
          !['process/exited', 'process/output', 'process/closed', 'process/started'].includes(
            msg.method
          ))
      )
        throw Error()
      executorPacket(this.trace, msg, false)
      this.peer.send(JSON.stringify(msg))
      return
    }
    const a = this.agent
    if (!a) throw Error()
    if (packet.kind === 'accessResult') {
      if (
        a instanceof CodexSession &&
        !this.relayed &&
        this.state === 'busy' &&
        this.clientTurn &&
        packet.turn === this.clientTurn &&
        safeId(packet.id) &&
        typeof packet.fullAccess === 'boolean'
      )
        a.accessResult(packet.id, packet.fullAccess)
      return
    }
    if (packet.kind === 'image' && this.state === 'ready') {
      if (!isImage(packet)) throw Error('图片无效。')
      const images = [...this.images, { mimeType: packet.mimeType, data: packet.data }]
      if (!fits(images)) throw Error('图片过大。')
      this.images = images
    } else if (
      packet.kind === 'prompt' &&
      this.state === 'ready' &&
      typeof packet.text === 'string' &&
      packet.text.trim() &&
      packet.text.length <= textLimit
    ) {
      this.shared = validRef(packet.ref)
      this.trace = this.diagnostics?.begin(
        'center',
        'model',
        {
          agent: this.provider,
          fullAccess: this.fullAccess,
          model: typeof packet.model === 'string' ? packet.model : this.selected,
          effort: typeof packet.effort === 'string' ? packet.effort : this.defaultEffort,
          delivered: false
        },
        this.link.id,
        packet.ref
      )
      const { context } = packet
      if (
        context !== undefined &&
        (typeof context !== 'string' || Buffer.byteLength(context) > contextLimit)
      )
        throw Error('早先的对话无效。')
      const images = this.images.splice(0)
      if ((packet.images ?? 0) !== images.length) throw Error('图片数量不一致。')
      if (packet.model !== undefined && (!safeModel(packet.model) || !packet.model))
        throw Error('模型名无效。')
      if (packet.effort !== undefined && !safeEffort(packet.effort)) throw Error('推理强度无效。')
      const selected = packet.model ?? this.selected
      const refuse = (text: string, code: Code) => this.emit({ type: 'failure', text }, code)
      if (isRelay(selected)) return refuse(denied, 'ACCESS_DENIED')
      if (this.relayed) {
        if (!this.link.canRelay || selected !== this.selected || !safeId(packet.round))
          return refuse(denied, 'ACCESS_DENIED')
        this.round = packet.round
        this.relaySteps =
          typeof packet.relaySteps === 'number' &&
          Number.isInteger(packet.relaySteps) &&
          packet.relaySteps > 0
            ? packet.relaySteps
            : undefined
      }
      const rule = this.link.access?.[this.provider]
      if (!allows(rule, selected)) return refuse(denied, 'ACCESS_DENIED')
      if (this.account && !this.account.catalog.data.some((r) => r.model === selected))
        return refuse('本次会话的账号不支持该模型，请换用原模型或新建会话。', 'MODEL_UNAVAILABLE')
      const row = this.catalog?.data.find((r) => r.model === selected)
      if (images.length && row && !row.images)
        return refuse('所选模型不支持图片，请换一个模型。', 'REQUEST_FAILED')
      if (this.work && !safeId(packet.turn)) throw Error()
      this.selected = selected
      this.state = 'busy'
      this.clientTurn = safeId(packet.turn) ? packet.turn : undefined
      const model = this.work || rule !== '*' ? selected : packet.model
      void this.dispatch(
        a,
        packet.text,
        packet.effort,
        model,
        {
          images,
          context,
          ...(this.clientTurn && packet.responseWait === 1 && { responseWait: true })
        },
        this.work ? (packet.turn as string) : undefined
      )
    } else if (
      packet.kind === 'approve' &&
      this.state === 'busy' &&
      this.approval &&
      packet.id === this.approval &&
      typeof packet.accept === 'boolean'
    ) {
      this.approval = ''
      const expired = !packet.accept && packet.expired === true
      const detail = packet.editFailure
      const editFailure =
        this.approvalTool === 'edit' &&
        !packet.accept &&
        !expired &&
        (detail === 'preview_limit' ||
          detail === 'invalid_request' ||
          detail === 'conflict' ||
          detail === 'permission_denied')
          ? detail
          : undefined
      this.trace?.step(expired ? 'timeout' : packet.accept ? 'approved' : 'denied', {
        tool: this.approvalTool
      })
      if (!packet.accept)
        this.trace?.warn(expired ? 'APPROVAL_TIMEOUT' : 'TOOL_DENIED', {
          stage: 'approval',
          stoppedBy: expired ? 'timeout' : 'peer',
          confirmed: false,
          tool: this.approvalTool,
          toolPhase: expired ? 'timeout' : 'denied',
          toolReason: expired ? 'approval_timeout' : (editFailure ?? 'rejected')
        })
      a.approve(packet.id, packet.accept, editFailure)
    } else if (packet.kind === 'cancel' && this.state === 'busy') {
      this.trace?.fail('CANCELLED', { stoppedBy: 'user', canContinue: true })
      this.approval = ''
      if (this.checking) {
        this.checking.abort()
        this.checking = undefined
        this.emit({ type: 'complete', text: '' })
        return
      }
      a.cancel()
    } else if (packet.kind === 'cancel') this.images = []
    else if (packet.kind !== 'approve') throw Error()
  }
  stop() {
    if (this.ended) return
    if (this.state !== 'ready') this.trace?.fail('INTERRUPTED')
    this.ended = true
    this.images = []
    this.checking?.abort()
    this.settle('interrupted')
    this.abort.abort()
    this.account?.release()
    this.peer?.terminate()
    this.server?.close()
    this.agent?.close()
    if (this.dir) {
      const dir = this.dir
      const timer = setTimeout(() => {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
        } catch {}
      }, 1800)
      timer.unref()
    }
  }
}
