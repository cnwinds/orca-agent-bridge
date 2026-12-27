import {
  providerIds,
  usagePeriods,
  type ModelSummary,
  type OwnUsage,
  type Provider,
  type UsagePeriod,
  type UsageSummary,
  type UsageTotals
} from '../protocol.ts'
import type { Link } from './transport.ts'
import type { Usage } from './usage.ts'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const totalsKeys = [
  'turns',
  'tokens',
  'reported',
  'input',
  'uncached',
  'cached',
  'output',
  'priced',
  'nanoUsd'
] as const
const agents = new Set<string>(providerIds)
const text = (v: unknown, max: number): v is string =>
  typeof v === 'string' &&
  v.length <= max &&
  !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(v)

function copyTotals(raw: Obj): UsageTotals | undefined {
  const totals = {} as UsageTotals
  for (const key of totalsKeys) {
    const value = raw[key]
    if (!count(value)) return undefined
    totals[key] = value
  }
  return totals
}
function copyModel(raw: unknown): ModelSummary | undefined {
  if (!isObj(raw)) return undefined
  const { agent, model, effort } = raw
  if (!text(agent, 32) || !agents.has(agent)) return undefined
  if (!text(model, 200) || !text(effort, 64)) return undefined
  const totals = copyTotals(raw)
  if (!totals) return undefined
  return { agent: agent as Provider, model, effort, ...totals }
}
function copySummary(raw: unknown): UsageSummary | undefined {
  if (!isObj(raw)) return undefined
  const totals = copyTotals(raw)
  if (!totals || !count(raw.blocked)) return undefined
  if (!Array.isArray(raw.models) || raw.models.length > 30) return undefined
  const models: ModelSummary[] = []
  for (const item of raw.models) {
    const model = copyModel(item)
    if (!model) return undefined
    models.push(model)
  }
  return { ...totals, blocked: raw.blocked, models }
}

// 只接受五周期汇总和白名单字段。多余字段丢弃，坏包返回 undefined。
export function readUsage(raw: unknown): OwnUsage | undefined {
  if (!isObj(raw)) return undefined
  const usage = raw.usage
  if (usage === 'off' || usage === 'error') return usage
  if (!isObj(usage)) return undefined
  const out = {} as Record<UsagePeriod, UsageSummary>
  for (const { value } of usagePeriods) {
    const summary = copySummary(usage[value])
    if (!summary) return undefined
    out[value] = summary
  }
  return out
}

function midnightAfter(now: number) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() + 1)
  return d.getTime()
}
function snapshot(usage: Usage | undefined, id: string): OwnUsage {
  if (!usage) return 'off'
  try {
    return readUsage({ usage: usage.own(id) }) ?? 'error'
  } catch {
    return 'error'
  }
}

// 向工作机推送本设备的五周期用量。返回的函数用于主动刷新，连接关闭时停止订阅和定时器。
export function watchUsage(link: Link, usage?: Usage): () => void {
  let disposed = false
  let last: string | undefined
  let due = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined

  function stop() {
    if (disposed) return
    disposed = true
    if (timer) clearTimeout(timer)
    timer = undefined
    due = 0
    unsubscribe?.()
    unsubscribe = undefined
  }
  function schedule() {
    if (disposed || !usage) return
    const now = usage.now()
    const at = midnightAfter(now)
    if (timer && due === at) return
    if (timer) clearTimeout(timer)
    due = at
    timer = setTimeout(
      () => {
        timer = undefined
        due = 0
        refresh()
      },
      Math.max(1000, at - now)
    )
    timer.unref?.()
  }
  function sync(force: boolean) {
    if (disposed) return
    const value = snapshot(usage, link.id)
    const key = JSON.stringify(value)
    if (!force && key === last) return
    last = key
    try {
      link.send({ kind: 'ownUsage', usage: value })
    } catch {
      stop()
    }
  }
  function refresh() {
    if (disposed) return
    schedule()
    sync(false)
  }

  link.onClose(stop)
  if (disposed) return refresh
  if (usage) unsubscribe = usage.subscribe(refresh)
  schedule()
  sync(true)
  return refresh
}
