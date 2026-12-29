import { setTimeout as delay } from 'node:timers/promises'
import {
  defaultLimit,
  defaultUsage,
  type Device,
  type DeviceLimit,
  type DeviceUsage,
  type OwnUsage,
  type UsageSettings,
  type UsageView,
  type UsageGroup
} from '../protocol.ts'
import { codexEmailOwner, type Counts, type QuotaSnapshot } from './meter.ts'
import { pace, validPaceState, type PaceState } from './pacing.ts'
import { Ledger, hour, midnight, storageError, type RequestInfo } from './usage-store.ts'

type Account = { snapshot: QuotaSnapshot; state?: PaceState; alias?: string; view: UsageGroup }
type Bucket = { at: number; balance: number; rate: number }
type Decision = { id?: number; wait?: number; error?: string; releaseUnsent?: () => void }
export type Admission = RequestInfo & {
  relayed?: boolean
  signal: AbortSignal
  quota?: () => Promise<QuotaSnapshot | undefined>
  waiting?: (seconds: number) => void
  allowed: () => boolean
}
function range(v: number, min: number, max: number) {
  return Number.isInteger(v) && v >= min && v <= max
}
function policy(s: UsageSettings): UsageSettings {
  if (
    !s ||
    !['off', 'observe', 'smart', 'fixed'].includes(s.mode) ||
    typeof s.auto !== 'boolean' ||
    !range(s.reserve, 0, 40) ||
    !range(s.weekend, 10, 100) ||
    !range(s.hourly, 1, 600) ||
    !range(s.steps, 1, 13)
  )
    throw Error('请检查额度、周末比例和速度范围。')
  const { mode, reserve, weekend, auto, hourly, steps } = s
  return { mode, reserve, weekend, auto, hourly, steps }
}
function checkLimit(s: DeviceLimit): DeviceLimit {
  if (!s || !range(s.weight, 1, 3) || !range(s.daily, 0, 10000) || typeof s.paused !== 'boolean')
    throw Error('设备限额无效。')
  return { daily: s.daily, weight: s.weight, paused: s.paused }
}
const quotaMissing = '无法确认 Codex 剩余额度，请稍后重试或在中心检查用量设置。'
const dailyStop = '今天的设备额度已用完，中心时间明天零点恢复。'
const stopped = '中心已暂停这台工作机。'
const waitText = (ms: number) =>
  '中心正在限速，约 ' +
  (ms < 60000 ? Math.ceil(ms / 1000) + ' 秒' : Math.ceil(ms / 60000) + ' 分钟') +
  '后可重试。'
export function fresh(q: QuotaSnapshot, now: number, ttl = 300000) {
  return (
    q.at <= now &&
    now - q.at < ttl &&
    q.at >= midnight(now) &&
    !!(q.short || q.week || q.denied) &&
    (!q.short || q.short.reset > now) &&
    (!q.week || q.week.reset > now)
  )
}

// 先按旧速率补足，再应用新速度。重连与重载都不能把空桶变满。
export function refill(old: Bucket | undefined, rate: number, now: number): Bucket {
  if (!rate) return { at: now, balance: 0, rate: 0 }
  if (!old) return { at: now, balance: 2, rate }
  const elapsed = Math.max(0, now - old.at)
  const balance = old.rate === 0 ? 1 : Math.min(2, old.balance + (elapsed * old.rate) / hour)
  return { at: Math.max(old.at, now), balance, rate }
}

export class Usage {
  private path: string
  private db?: Ledger
  private clock: () => number
  private change: () => void
  private settings = defaultUsage()
  private error = ''
  private summaryError = false
  private unavailable = false
  private accounts = new Map<string, Account>()
  private limits = new Map<string, DeviceLimit>()
  private status = new Map<string, { at: number; message: string }>()
  private cache = new Map<string, { day: number; value: DeviceUsage }>()
  private demand = new Map<string, Map<string, number>>()
  private readonly listeners = new Set<() => void>()
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  private closed = false
  constructor(
    path = ':memory:',
    change = () => {},
    clock = Date.now,
    sleep = (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal })
  ) {
    this.path = path
    this.clock = clock
    this.sleep = sleep
    this.change = () => {
      try {
        change()
      } finally {
        for (const listener of [...this.listeners]) {
          try {
            listener()
          } catch {
            /* 单个订阅失败不影响面板更新和其他订阅。 */
          }
        }
      }
    }
    try {
      if (!Ledger.exists(path)) return
      const db = (this.db = new Ledger(path, this.settings))
      const saved = db.read<UsageSettings>('policy')
      if (!saved) throw Error(storageError)
      this.settings = policy(saved)
      for (const [id, v] of db.entries('device:')) this.limits.set(id, checkLimit(v))
      for (const [key, v] of db.entries('account:')) {
        if (!v?.view || v.snapshot?.owner !== key || !validPaceState(v.state)) throw Error()
        this.accounts.set(key, v)
      }
      db.cleanup(this.clock())
    } catch {
      this.unavailable = true
      this.error = storageError
    }
  }
  get recovered() {
    return !!this.db?.recovered
  }
  now() {
    return this.clock()
  }
  subscribe(listener: () => void) {
    if (this.closed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  get enabled() {
    return this.settings.mode !== 'off' || this.unavailable
  }
  get needsQuota() {
    return this.settings.mode === 'smart' || this.settings.mode === 'observe'
  }
  private get enforce() {
    return this.settings.mode === 'smart' || this.settings.mode === 'fixed'
  }
  get relaySteps() {
    return this.enforce ? this.settings.steps : undefined
  }
  // 纯工作机不建中心用量库。首次统计或显式设置模式时保存策略，重启时按原值恢复。
  private ledger(settings = this.settings) {
    if (this.db) return this.db
    this.db = new Ledger(this.path, settings)
    this.error = ''
    return this.db
  }
  configure(raw: UsageSettings) {
    const settings = policy(raw)
    if (this.unavailable) throw Error(storageError)
    try {
      if (this.db) this.db.put('policy', settings)
      else this.ledger(settings)
      this.settings = settings
      this.cache.clear()
      this.status.clear()
      this.error = ''
      this.summaryError = false
      if (this.needsQuota) {
        for (const record of [...this.accounts.values()]) this.quota(record.snapshot, record.alias)
      }
      this.change()
    } catch {
      this.error = storageError
      throw Error(storageError)
    }
  }
  setLimit(id: string, raw: DeviceLimit) {
    const value = checkLimit(raw)
    if (this.unavailable || !this.enabled) throw Error('请先开启用量管理。')
    try {
      this.ledger().put('device:' + id, value)
    } catch {
      throw Error(storageError)
    }
    this.limits.set(id, value)
    this.status.delete(id)
    this.cache.delete(id)
    this.change()
  }
  private limit(id: string) {
    return this.limits.get(id) ?? defaultLimit()
  }
  private dirty(id: string) {
    this.cache.delete(id)
    this.change()
  }
  private failed() {
    if (!this.error) {
      this.error = storageError
      this.change()
    }
  }
  private recorded() {
    if (this.observing) this.error = ''
  }
  private summaryFor(id: string, now: number) {
    const old = this.cache.get(id),
      day = midnight(now)
    if (!old || old.day !== day || this.summaryError) {
      const s = this.status.get(id)
      const value = this.ledger().summary(id, now, this.limit(id), s && s.at >= day ? s.message : '')
      this.cache.set(id, { day, value })
      this.summaryError = false
    }
    return this.cache.get(id)!.value
  }
  view(devices: Device[]): UsageView {
    const groups: UsageGroup[] = []
    const now = this.clock()
    if (this.needsQuota)
      for (const a of this.accounts.values()) {
        if (now - a.snapshot.at > 7 * 24 * hour) continue
        groups.push(fresh(a.snapshot, now) ? a.view : { ...a.view, rate: 0, reason: '待刷新' })
      }
    if (!this.closed && this.enabled && !this.unavailable) {
      try {
        for (const d of devices) d.usage = this.summaryFor(d.id, now)
      } catch {
        if (this.observing) this.summaryError = true
        else this.error = storageError
      }
    }
    return {
      settings: this.settings,
      groups,
      ...((this.error || this.summaryError) && { error: storageError })
    }
  }
  own(id: string): OwnUsage {
    if (this.closed || !this.enabled) return 'off'
    if (this.unavailable || (this.error && this.db)) return 'error'
    try {
      const value = this.summaryFor(id, this.clock())
      return {
        today: value.today,
        yesterday: value.yesterday,
        week: value.week,
        seven: value.seven,
        month: value.month
      }
    } catch {
      if (this.observing) this.summaryError = true
      else this.error = storageError
      return 'error'
    }
  }
  // 新会话优先跳过已知处于保护期的登录。每轮再用当前进程核实真实账号。
  eligible(email: string) {
    if (this.settings.mode !== 'smart') return true
    const alias = codexEmailOwner(email)
    const account = [...this.accounts.values()].find(
      (a) => alias && (a.alias === alias || a.snapshot.owner === alias)
    )
    return !account || !fresh(account.snapshot, this.clock(), 60000) || account.view.rate > 0
  }
  private risk(db: Ledger, owner: string, model: string, effort: string) {
    const costs = db.read<number[]>(['risk', owner, model, effort].join('|')) ?? []
    return costs.length >= 30
      ? costs.sort((a, b) => a - b)[Math.ceil(costs.length * 0.9) - 1]
      : undefined
  }
  private calculate(
    db: Ledger,
    q: QuotaSnapshot,
    now: number,
    alias?: string,
    exclude = false
  ): Account {
    const old = this.accounts.get(q.owner)
    const prev = old?.snapshot
    if (old && prev && prev.at > q.at) q = prev
    if (prev?.week && q.week && prev.week.reset === q.week.reset && prev.at < q.at) {
      const cost = prev.week.remaining - q.week.remaining
      const sample = cost > 0 && q.at - prev.at <= 15 * 60000 && db.sample(q.owner, prev.at, q.at)
      if (sample) {
        const key = ['risk', q.owner, sample.model, sample.effort].join('|')
        const values = db.read<number[]>(key) ?? []
        db.put(key, [...values.slice(-59), cost])
      }
    }
    let pending = 0
    if (q.week) {
      for (const row of db.pending(q.owner, q.at)) {
        // 只有完整样本才用历史第 90 百分位，否则先按 1 个百分点的安全余量预留。
        pending += this.risk(db, q.owner, row.model, row.effort) ?? 1
      }
    }
    const p = pace({ settings: this.settings, now, snapshot: q, previous: old?.state, pending, exclude })
    const view: UsageGroup = {
      label: old?.view.label ?? 'Codex ' + (this.accounts.size + 1),
      at: q.at,
      rate: p.rate,
      reason: p.reason,
      ...(q.week && { week: q.week.remaining }),
      ...(q.short && { short: q.short.remaining }),
      ...(p.target != null && { target: p.target }),
      ...(p.left != null && { left: p.left }),
      weekend: p.weekend
    }
    const record = { snapshot: q, state: p.state, alias: alias || old?.alias, view }
    db.put('account:' + q.owner, record)
    return record
  }
  quota(q: QuotaSnapshot, alias?: string) {
    if (!this.needsQuota || this.closed || this.unavailable) return
    const now = this.clock()
    if (!fresh(q, now) || q.at < (this.accounts.get(q.owner)?.snapshot.at ?? 0)) return
    try {
      const db = this.ledger()
      const record = db.atomic(() => this.calculate(db, q, now, alias))
      this.recorded()
      this.accounts.set(q.owner, record)
      this.change()
    } catch {
      this.failed()
    }
  }
  private throttle(db: Ledger, r: RequestInfo, owner: string, rate: number, now: number) {
    const key = 'bucket:' + owner
    const bucket = refill(db.read<Bucket>(key), rate, now)
    const recent = db.recent(owner, r.agent, now)
    const until = recent.length >= rate ? recent[recent.length - rate].ts + hour - now : 0
    const refillTime = Math.ceil(((1 - bucket.balance) * hour) / rate - 1e-6)
    const next = Math.max(0, until, refillTime)
    // 只为仍在竞争的设备保留份额。空闲时借出，设备总日限始终生效。
    const demand = this.demand.get(owner) ?? new Map<string, number>()
    const hold = Math.min(300000, Math.ceil((2 * hour) / rate))
    demand.set(r.device, now + hold)
    this.demand.set(owner, demand)
    const counts = new Map<string, number>()
    for (const { device } of recent) counts.set(device, (counts.get(device) ?? 0) + 1)
    let totalWeight = 0
    for (const [id, expiry] of demand) {
      if (expiry <= now || this.limit(id).paused) demand.delete(id)
      else totalWeight += this.limit(id).weight
    }
    let fair = 0
    if (demand.size > 1) {
      const share = (id: string) => (rate * this.limit(id).weight) / totalWeight
      if ((counts.get(r.device) ?? 0) >= share(r.device)) {
        for (const [id, expiry] of demand) {
          if (id !== r.device && (counts.get(id) ?? 0) < share(id)) fair = Math.max(fair, expiry - now)
        }
      }
    }
    const wait = Math.max(fair, next)
    if (!wait) bucket.balance = Math.max(0, bucket.balance - 1)
    db.put(key, bucket)
    return wait
  }
  private decide(r: Admission, q: QuotaSnapshot | undefined, now: number, allowWait: boolean): Decision {
    if (this.closed || r.signal.aborted || !r.allowed()) return { error: '本轮授权已失效。' }
    if (this.unavailable) return { error: storageError }
    if (!this.enabled) return {}
    if (this.enforce && this.error) return { error: storageError }
    // 中转不持有上游的账号额度。智能配速由上游执行，本机按小时限速与设备限额执行。
    const smart = this.settings.mode === 'smart' && r.agent === 'codex' && !r.relayed
    const limit = this.limit(r.device)
    const current = q && this.accounts.get(q.owner)?.snapshot
    if (current && q && current.at >= q.at) q = current
    const owner = this.needsQuota ? (q?.owner ?? r.agent) : r.agent
    let account: Account | undefined
    try {
      const db = this.ledger()
      const result = db.atomic<Decision>(() => {
        if (q && this.needsQuota && fresh(q, now)) account = this.calculate(db, q, now)
        const block = (error: string): Decision => {
          if (account?.state?.day) {
            account.state.day.skip = true
            db.put('account:' + owner, account)
          }
          db.start(r, owner, now, true)
          return { error }
        }
        if (this.enforce) {
          if (limit.paused) return block(stopped)
          // 同一工作机可以同时执行多轮，每轮开始时即计入每日上限和发送频率。
          if (limit.daily && db.turns(r.device, now) >= limit.daily) return block(dailyStop)
          if (smart && !account) return block(quotaMissing)
          const rate = smart ? account!.view.rate : this.settings.hourly
          if (!rate) {
            db.put('bucket:' + owner, refill(undefined, 0, now))
            return block(account!.view.reason + '，请稍后重试。')
          }
          if (smart && account?.view.left != null) {
            const estimate = this.risk(db, owner, r.model, r.effort)
            if (estimate !== undefined && estimate > account.view.left)
              return block('本轮预计用量超过今日剩余目标，请稍后重试。')
          }
          const wait = this.throttle(db, r, owner, rate, now)
          if (wait > 0) {
            if (allowWait && wait <= 10000) return { wait }
            return block(waitText(wait))
          }
        }
        const id = db.start(r, owner, now)
        const billed = this.enforce
        return { id, releaseUnsent: () => this.releaseUnsent(id, r.device, billed ? owner : '') }
      })
      this.recorded()
      if (account) this.accounts.set(owner, account)
      this.status.set(r.device, { at: now, message: result.error ?? (result.wait ? '等待发送' : '') })
      this.dirty(r.device)
      return result
    } catch {
      this.failed()
      return this.enforce ? { error: storageError } : {}
    }
  }
  // 如果同一批传输帧中紧接着到达取消，模型尚未收到请求，原子退还占位与发送机会。
  private releaseUnsent(id: number, device: string, owner: string) {
    const db = this.db
    if (!db || this.closed) return
    try {
      db.atomic(() => {
        if (!db.removeUnsent(id, device) || !owner) return
        const key = 'bucket:' + owner
        const bucket = db.read<Bucket>(key)
        if (bucket && bucket.rate > 0)
          db.put(key, { ...bucket, balance: Math.min(2, bucket.balance + 1) })
      })
      this.dirty(device)
    } catch {
      this.failed()
    }
  }
  get observing() {
    return this.settings.mode === 'observe'
  }
  async admit(r: Admission): Promise<Decision> {
    let q: QuotaSnapshot | undefined
    if (this.needsQuota && r.agent === 'codex') q = await r.quota?.().catch(() => undefined)
    let decision = this.decide(r, q, this.clock(), true)
    if (!decision.wait) return decision
    const deadline = this.clock() + decision.wait
    try {
      for (let ms = decision.wait; ms > 0; ms = deadline - this.clock()) {
        r.signal.throwIfAborted()
        r.waiting?.(Math.ceil(ms / 1000))
        await this.sleep(Math.min(1000, ms), r.signal)
      }
      if (!r.signal.aborted) r.waiting?.(0)
      // 等待期间可能暂停、撤销、新增竞争者或额度变化，重新检查后再发送。
      if (this.needsQuota && r.agent === 'codex') q = await r.quota?.().catch(() => undefined)
      decision = this.decide(r, q, this.clock(), false)
      return decision
    } finally {
      if (r.signal.aborted) {
        this.status.delete(r.device)
        this.demand.get(q?.owner ?? r.agent)?.delete(r.device)
        this.dirty(r.device)
      }
    }
  }
  beforeStep(id: number | undefined, device: string, step: number) {
    if (this.enforce && (this.limit(device).paused || step > this.settings.steps || this.error))
      throw Error('已达本轮调用上限。')
    if (!id || this.closed) return
    try {
      this.db?.step(id)
    } catch {
      this.failed()
      if (this.enforce) throw Error(storageError)
    }
  }
  note(id: number | undefined, device: string, c: Counts) {
    if (!id || this.closed) return
    try {
      this.db?.note(id, c)
      this.dirty(device)
    } catch {
      this.failed()
    }
  }
  finish(id: number | undefined, device: string, status: 'complete' | 'failure' | 'interrupted') {
    if (!id || this.closed) return
    try {
      this.db?.finish(id, status)
      this.dirty(device)
    } catch {
      this.failed()
    }
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.listeners.clear()
    this.db?.close()
  }
}
