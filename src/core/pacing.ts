import type { UsageSettings } from '../protocol.ts'
import type { QuotaSnapshot } from './meter.ts'

type Sample = {
  date: number
  // 以中心本地自然日划分六段，每段只记周余额实际下降的百分点。
  bands: number[]
}
type Plan = Sample & {
  start: number
  reset: number
  opening: number
  remaining: number
  skip: boolean
}

export type PaceState = {
  owner: string
  at: number
  held: boolean
  shortUntil?: number
  history: Sample[]
  day?: Plan
  floating?: boolean
}
export type PaceInput = {
  settings: UsageSettings
  snapshot: QuotaSnapshot
  now: number
  previous?: PaceState
  pending?: number
  // 发生离线、拦截等情况时不把这天的低消耗当成日常需求。
  exclude?: boolean
}
export type PaceResult = {
  state: PaceState
  rate: number
  reason: string
  weekend: number
  target?: number
  left?: number
  forecast?: number
}

const hour = 3_600_000
const bands = 6
const fraction = (n: number) => Math.min(1, Math.max(0, n))
const percent = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 100
const epoch = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n < 8e15
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

function sample(row: Sample) {
  return (
    row &&
    epoch(row.date) &&
    Array.isArray(row.bands) &&
    row.bands.length === bands &&
    row.bands.every(percent) &&
    sum(row.bands) <= 100.000001
  )
}
export function validPaceState(value: unknown): value is PaceState {
  const v = value as PaceState
  const d = v?.day
  return (
    !!v &&
    typeof v.owner === 'string' &&
    !!v.owner &&
    epoch(v.at) &&
    typeof v.held === 'boolean' &&
    (v.shortUntil === undefined || epoch(v.shortUntil)) &&
    (v.floating === undefined || typeof v.floating === 'boolean') &&
    Array.isArray(v.history) &&
    v.history.length <= 56 &&
    v.history.every(sample) &&
    (d === undefined ||
      (!!sample(d) &&
        epoch(d.start) &&
        epoch(d.reset) &&
        d.date <= d.start &&
        d.start <= v.at &&
        v.at < d.reset &&
        percent(d.opening) &&
        percent(d.remaining) &&
        typeof d.skip === 'boolean'))
  )
}

// 用日历加减天数，避免跨夏令时后把下一天的零点挪到 01:00。
function midnight(time: number, offset = 0) {
  const d = new Date(time)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset).getTime()
}
function weekend(date: number) {
  const n = new Date(date).getDay()
  return n === 0 || n === 6
}

// 每个时段实际重叠的比例，供记录消耗和按时段预测使用。
function overlap(date: number, from: number, to: number) {
  const width = (midnight(date, 1) - date) / bands
  return Array.from(
    { length: bands },
    (_, i) => fraction((to - date) / width - i) - fraction((from - date) / width - i)
  )
}
function profile(all: Sample[], rest: boolean) {
  const rows = all.filter((s) => weekend(s.date) === rest).sort((a, b) => sum(a.bands) - sum(b.bands))
  // 四周内无需每天在线。两类日期分别要求至少六成和一半的样本。
  if (rows.length < (rest ? 4 : 12)) return
  const trim = Math.floor(rows.length / 8)
  const clean = rows.slice(trim, rows.length - trim)
  return Array.from({ length: bands }, (_, i) => sum(clean.map((r) => r.bands[i])) / clean.length)
}

function learn(state: PaceState, today: number, settings: UsageSettings) {
  const manual = { weekend: settings.weekend }
  if (!settings.auto || !state.history.some((row) => row.date <= midnight(today, -28))) return manual
  const work = profile(state.history, false)
  const rest = profile(state.history, true)
  if (!work || !rest || !sum(work)) return manual
  return { work, rest, weekend: Math.max(10, Math.min(100, Math.round((100 * sum(rest)) / sum(work)))) }
}

function record(state: PaceState, snapshot: QuotaSnapshot, skip: boolean) {
  const { at, week } = snapshot
  const date = midnight(at)
  const prior = state.day
  state.history = state.history.filter((s) => s.date >= midnight(date, -56))
  if (!week) {
    delete state.day
    delete state.floating
    return
  }
  // 上次重置尚未发生，终点却大幅移动，不能每天根据移动的终点额外发一份配额。
  if (!prior || at >= prior.reset) delete state.floating
  else if (Math.abs(week.reset - prior.reset) > 60_000) state.floating = true
  const same = prior && prior.reset > at && !state.floating
  const next = !!prior && date === midnight(prior.date, 1)
  const quiet = next && same && prior.remaining === week.remaining
  // 隔夜读数相同才能把空档视为未消耗。重置或读数变化时，至少需要日界附近的样本。
  const closed = quiet || (date - state.at <= hour && (!same || at - date <= hour))
  if (prior && next && !prior.skip && closed) {
    state.history.push({ date: prior.date, bands: prior.bands })
  }
  if (prior && same && prior.date === date) {
    const delta = prior.remaining - week.remaining
    const cells = overlap(date, state.at, at)
    const duration = sum(cells)
    // 当天只有上班和下班两次读数时，日总额仍然可信，时段内按持续时间摊开。
    const excluded = prior.skip || skip || delta < 0 || (delta > 0 && !duration)
    state.day = {
      ...prior,
      // 返还或上游校正只影响实际差额，仍从原来的起点计算，不能重复发今天的预算。
      opening: Math.max(prior.opening, week.remaining),
      remaining: week.remaining,
      skip: excluded,
      bands:
        excluded || !duration
          ? prior.bands
          : prior.bands.map((x, i) => x + (delta * cells[i]) / duration)
    }
  } else {
    // 不跨重置拼接差额。夜间余额未变时，新一天可从零点开始计。
    const start = quiet ? date : at
    state.day = {
      date,
      start,
      reset: week.reset,
      opening: week.remaining,
      remaining: week.remaining,
      bands: Array(bands).fill(0),
      skip: skip || !!state.floating || start - date > hour || prior?.date === date
    }
  }
}

type Demand = { weekend: number; work?: number[]; rest?: number[] }

function budget(day: Plan, now: number, reserve: number, demand: Demand, pending: number) {
  let weights = 0
  let today = 0
  for (let date = day.date; date < day.reset; date = midnight(date, 1)) {
    const rest = weekend(date)
    const profile = rest ? demand.rest : demand.work
    const part = overlap(date, Math.max(date, day.start), day.reset)
    const scale =
      profile && sum(profile)
        ? sum(part.map((v, i) => v * profile[i])) / sum(profile)
        : sum(part) / bands
    const weight = (rest ? demand.weekend / 100 : 1) * scale
    if (date === day.date) today = weight
    weights += weight
  }
  const target = weights > 0 ? (Math.max(0, day.opening - reserve) * today) / weights : 0
  const left = Math.max(0, target - (day.opening - day.remaining) - pending)
  const profile = weekend(day.date) ? demand.rest : demand.work
  const end = Math.min(midnight(day.date, 1), day.reset)
  const part = overlap(day.date, now, end)
  const forecast =
    profile && sum(profile)
      ? sum(part.map((v, i) => v * profile[i]))
      : target * fraction((end - now) / (end - day.start))
  return { target, left, forecast }
}

export function pace(input: PaceInput): PaceResult {
  const { settings, now, snapshot, previous, pending = 0 } = input
  const { owner, at, short, week, denied } = snapshot
  const state: PaceState =
    previous && previous.owner === owner ? { ...previous } : { owner, at: 0, history: [], held: false }
  const windows = [short, week].filter((v) => v !== undefined)
  if (
    !epoch(at) ||
    !epoch(now) ||
    at < state.at ||
    at > now ||
    (week && at < midnight(now)) ||
    // 新账号可以只有单窗。已知另一窗口仍有效时，不允许它被一份残缺的回报抹掉。
    (!short && (state.shortUntil ?? 0) > now) ||
    (!week && (state.day?.reset ?? 0) > now) ||
    !windows.length ||
    windows.some(
      (w) =>
        !w || !percent(w.remaining) || !epoch(w.reset) || w.reset <= now || w.reset > now + 8 * 24 * hour
    )
  ) {
    if (state.day) state.day = { ...state.day, skip: true }
    return {
      rate: 0,
      state,
      reason: denied ? '服务商已限制使用' : '等待刷新额度',
      weekend: settings.weekend
    }
  }

  if (short) state.shortUntil = short.reset
  else delete state.shortUntil
  const lowest = Math.min(...windows.map((w) => w.remaining))
  const reserve = settings.reserve
  // 只有真实余额触发滞后。临时预占可以取消，本身不改变账号保护状态。
  state.held = lowest <= reserve || (state.held && (at <= state.at || lowest < reserve + 5))
  record(state, snapshot, !!input.exclude || !!denied || state.held)
  state.at = at
  const demand = learn(state, midnight(now), settings)
  const out = { state, weekend: demand.weekend }
  if (denied) return { ...out, rate: 0, reason: '服务商已限制使用' }
  if (state.held) return { ...out, rate: 0, reason: lowest <= reserve ? '已到保留线' : '等待额度恢复' }
  const shortRate = short ? fraction((short.remaining - reserve) / 30) : 1
  let ratio = shortRate
  let reason = shortRate < 1 ? '5 小时额度偏低' : '正常'
  let plan: ReturnType<typeof budget> | undefined
  if (state.day && !state.floating) {
    plan = budget(state.day, now, reserve, demand, Math.max(0, pending))
    const daily = plan.forecast ? fraction(plan.left / plan.forecast) : Number(plan.left > 0)
    if (daily < ratio) {
      ratio = daily
      reason = '今日消耗较快'
      if (!plan.left) {
        const available = plan.target - (state.day.opening - state.day.remaining)
        reason = available > 0 && pending > 0 ? '额度已预占' : '今日目标已用完'
      }
    }
  } else if (week) {
    const fallback = fraction((week.remaining - reserve - Math.max(0, pending)) / 30)
    if (fallback < ratio) {
      ratio = fallback
      reason = '周额度偏低'
    }
  }
  const rate = Math.floor(settings.hourly * ratio + 1e-9)
  if (!rate && ratio > 0) reason = '等待额度回升'
  return { ...out, ...plan, rate, reason }
}
