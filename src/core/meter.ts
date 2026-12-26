import { createHash } from 'node:crypto'

// 这些对象只在中心进程中流动。缓存命中包含于输入，推理包含于输出，不重复累加。
export type Counts = {
  total: number
  input?: number
  output?: number
  cached?: number
  write?: number
  reasoning?: number
  aggregate?: boolean
}
type Window = { remaining: number; reset: number }
export type QuotaSnapshot = {
  owner: string
  at: number
  short?: Window
  week?: Window
  denied?: boolean
}
export type Meter = {
  usage: (counts: Counts) => void
  bindUsage?: () => (counts: Counts) => void
  beforeStep: () => void
  quota: (snapshot: QuotaSnapshot) => void
  invalidateQuota?: () => void
}
type Obj = Record<string, unknown>

function object(value: unknown): value is Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

// Pi 和 Cursor 回报的是未命中缓存的输入量，缓存读写各计一次。缺报不能默认为零消耗。
export function textUsage(value: unknown, agent: 'cursor' | 'pi'): Counts | undefined {
  if (!object(value)) return
  const pi = agent === 'pi'
  const base = pi ? value.input : value.inputTokens
  const output = pi ? value.output : value.outputTokens
  const cached = (pi ? value.cacheRead : value.cacheReadTokens) ?? 0
  const write = (pi ? value.cacheWrite : value.cacheWriteTokens) ?? 0
  if (!count(base) || !count(output) || !count(cached) || !count(write)) return
  const input = base + cached + write
  const total = value.totalTokens ?? input + output
  if (!count(input) || !count(total) || !total || total < input + output) return
  const reasoning = value.reasoningTokens
  return {
    total,
    input,
    output,
    cached,
    ...(write && { write }),
    ...(count(reasoning) && reasoning <= output && { reasoning })
  }
}

const parts = ['input', 'output', 'cached', 'reasoning'] as const
function breakdown(v: unknown): Counts | undefined {
  if (!object(v) || !count(v.totalTokens)) return
  const c: Counts = { total: v.totalTokens }
  if (count(v.inputTokens)) c.input = v.inputTokens
  if (count(v.outputTokens)) c.output = v.outputTokens
  if (count(v.cachedInputTokens)) c.cached = v.cachedInputTokens
  if (count(v.reasoningOutputTokens)) c.reasoning = v.reasoningOutputTokens
  return c
}

// 新线程的初始基线为零。恢复的线程带有以前的累计值，首次只采纳最后一次调用。
// 按总量水位处理重复、乱序与延迟通知。
export class CodexUsage {
  private turns = new Map<string, { index: number; report?: Meter['usage'] }>()
  private index = 0
  private last: number
  private children = new Map<string, number>()
  private baseline: Counts = { total: 0, input: 0, output: 0, cached: 0, reasoning: 0 }
  constructor(resumed = false) {
    this.last = resumed ? -1 : 0
  }
  // 子任务可能带着主任务的上下文开始，累计值不能相减，每次只计最近一次调用。
  child(thread: string, data: unknown, report: Meter['usage']) {
    if (!object(data)) return
    const next = breakdown(data.total)
    const tail = breakdown(data.last)
    if (!next || !tail?.total || next.total <= (this.children.get(thread) ?? 0)) return
    this.children.set(thread, next.total)
    report(tail)
  }
  bind(id: string, report?: Meter['usage']) {
    if (!id || this.turns.has(id)) return
    this.turns.set(id, { index: ++this.index, report })
    if (this.turns.size > 8) this.turns.delete(this.turns.keys().next().value!)
  }
  update(id: string, data: unknown, active?: Meter['usage']) {
    const turn = this.turns.get(id)
    if (!turn || turn.index < this.last || !object(data)) return
    const next = breakdown(data.total)
    const prev = this.baseline
    if (!next || next.total <= prev.total) return
    const gap = turn.index > this.last + 1
    this.last = turn.index
    this.baseline = next
    const report = turn.report ?? active
    if (!report) return
    const delta: Counts = { total: next.total - prev.total }
    const tail = breakdown(data.last)
    if (gap) {
      // 上轮完全缺报时不能把整个累计差值算到下一轮。最多采纳可核验的最后一次调用。
      if (tail && tail.total > 0 && tail.total <= delta.total) report(tail)
      return
    }
    // 只有末次调用与本次增量相符，才能确认请求长度，并用末次明细补齐缺报。
    if (tail?.total !== delta.total) delta.aggregate = true
    for (const key of parts) {
      const a = prev[key],
        b = next[key]
      if (a !== undefined && b !== undefined && b >= a && b - a <= delta.total) delta[key] = b - a
      else if (!delta.aggregate && tail?.[key] !== undefined) delta[key] = tail[key]
    }
    report(delta)
  }
}

export function codexEmailOwner(email: string) {
  const normalized = email.trim().toLowerCase()
  return /^[^\s@]+@[^\s@]+$/.test(normalized)
    ? createHash('sha256')
        .update('codex/email\0' + normalized)
        .digest('hex')
    : ''
}
function accountOwner(id: unknown) {
  return typeof id === 'string' && /^[^\s\0]{1,256}$/.test(id)
    ? createHash('sha256')
        .update('codex/account\0' + id)
        .digest('hex')
    : ''
}

function primary(payload: Obj) {
  const groups = payload.rateLimitsByLimitId
  if (groups != null && !object(groups)) return
  // 主账户表和多组视图是同一次回报。其他模型的额度组没有可靠映射，不能相加。
  const data = object(groups) && Object.keys(groups).length ? groups.codex : payload.rateLimits
  if (object(data) && (data.limitId == null || data.limitId === 'codex')) return data
}

export class CodexQuota {
  private account = ''
  private email = ''
  private ordinaryBlocked = false
  private spendBlocked = false
  private blocked = false
  private previous?: QuotaSnapshot
  invalidate() {
    this.previous = undefined
  }
  verify(current: Obj) {
    if (!object(current.account) || current.account.type !== 'chatgpt') return false
    const id =
      (object(current.workspaceRouting) ? current.workspaceRouting.chatgptAccountId : undefined) ??
      current.account.accountId ??
      current.accountId
    const owner = accountOwner(id)
    const email = typeof current.account.email === 'string' ? codexEmailOwner(current.account.email) : ''
    if (
      (id != null && !owner) ||
      (!owner && !email) ||
      (this.email && this.email !== email) ||
      (this.account && owner && this.account !== owner)
    )
      return false
    this.account ||= owner
    this.email ||= email
    return true
  }
  snapshot(payload: Obj, sparse = false, at = Date.now()): QuotaSnapshot | undefined {
    if (!this.account && !this.email) return
    const id = accountOwner(payload.accountId)
    if ((payload.accountId != null && !id) || (id && this.account && id !== this.account)) return
    const data = primary(payload)
    if (!data && payload.ordinaryUsageAllowed !== false) return
    this.account ||= id
    const owner = this.account || this.email
    // 禁止按百分比或稀疏通知猜测上游已解除支出限制。
    if (typeof payload.ordinaryUsageAllowed === 'boolean')
      this.ordinaryBlocked = !payload.ordinaryUsageAllowed
    if (typeof data?.spendControlReached === 'boolean') this.spendBlocked = data.spendControlReached
    if (data?.rateLimitReachedType != null || (!sparse && data))
      this.blocked = !!data?.rateLimitReachedType
    const denied = this.ordinaryBlocked || this.spendBlocked || this.blocked
    const snapshot: QuotaSnapshot = { owner, at, ...(denied && { denied: true }) }
    const invalid = denied ? { owner, at, denied: true } : undefined
    if (!data) return invalid
    // 稀疏通知可能没有工作区标识或只携带一个窗口，首次仍须通过完整读取绑定主体。
    if (sparse && !this.previous) return invalid
    for (const value of [data.primary, data.secondary]) {
      if (value == null) continue
      if (!object(value)) return invalid
      const { usedPercent, windowDurationMins, resetsAt } = value
      const kind =
        windowDurationMins === 300 ? 'short' : windowDurationMins === 10080 ? 'week' : undefined
      if (
        !kind ||
        snapshot[kind] ||
        typeof usedPercent !== 'number' ||
        !(usedPercent >= 0 && usedPercent <= 100) ||
        !count(resetsAt) ||
        !Number.isSafeInteger(resetsAt * 1000) ||
        resetsAt * 1000 <= at
      )
        return invalid
      snapshot[kind] = { remaining: 100 - usedPercent, reset: resetsAt * 1000 }
    }
    if (!snapshot.short && !snapshot.week) return invalid
    // 稀疏通知保留未更新窗口的原始时间，避免局部更新使另一个已过期窗口重新生效。
    if (sparse && this.previous?.owner === owner) {
      for (const key of ['short', 'week'] as const) {
        const old = this.previous[key]
        if (old && !snapshot[key]) {
          // 新的拒绝必须立即生效，不能让另一窗口较早的时间戳使它过期。
          if (denied || old.reset <= at) return invalid
          snapshot[key] = old
          snapshot.at = Math.min(snapshot.at, this.previous.at)
        }
      }
    }
    this.previous = snapshot
    return snapshot
  }
}
