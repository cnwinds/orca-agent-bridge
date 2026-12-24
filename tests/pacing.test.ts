import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { defaultUsage } from '../src/protocol.ts'
import { pace, validPaceState, type PaceInput, type PaceState } from '../src/core/pacing.ts'
import type { QuotaSnapshot } from '../src/core/meter.ts'

const hour = 3600000
// 2026-01-05 为周一。使用本地时区创建日期，避免依赖 UTC 偏移。
const day = (offset = 0, h = 0) => new Date(2026, 0, 5 + offset, h).getTime()
const settings = { ...defaultUsage(), mode: 'smart' as const }
const owner = 'a'.repeat(64)
const week = (at: number, remaining: number, reset = day(7)): QuotaSnapshot => ({
  owner,
  at,
  week: { remaining, reset }
})
const short = (at: number, remaining: number): QuotaSnapshot => ({
  owner,
  at,
  short: { remaining, reset: at + 5 * hour }
})
function check(snapshot: QuotaSnapshot, previous?: PaceState, options: Partial<PaceInput> = {}) {
  const result = pace({ snapshot, previous, now: snapshot.at, settings, ...options })
  assert.ok(validPaceState(JSON.parse(JSON.stringify(result.state))))
  assert.ok(Number.isInteger(result.rate) && result.rate >= 0 && result.rate <= settings.hourly)
  return result
}
test('整周按工作日和休息日分配，每天重新按真实余额计算，工作日未用完的留给周末', () => {
  const start = check(week(day(), 100))
  assert.equal(start.target, 80 / 5.5)
  assert.equal(start.rate, 60)
  const fri = check(week(day(4), 38), start.state)
  assert.equal(fri.target, 12)
  const saved = structuredClone(fri.state)
  const noon = check(week(day(4, 12), 29), fri.state)
  assert.equal(noon.target, 12)
  assert.equal(noon.left, 3)
  assert.equal(noon.forecast, 6)
  assert.equal(noon.rate, 30)
  assert.deepEqual(saved, fri.state)
  const sat = check(week(day(5), 29), noon.state)
  assert.equal(sat.target, 4.5)
  assert.equal(sat.rate, 60)
  const sun = check(week(day(6), 26), sat.state)
  assert.equal(sun.target, 6)
  assert.equal(sun.rate, 60)
  const newWeek = check(week(day(7), 100, day(14)), sun.state)
  assert.equal(newWeek.target, start.target)
})

test('周中非零点重置和首次启动都只按实际剩余时段规划，模式与比例可修改', () => {
  const initial = check(week(day(0, 12), 60, day(2, 12)))
  assert.equal(initial.target, 10)
  assert.equal(initial.rate, 60)
  const friday = check(week(day(4), 38))
  const equal = check(week(day(4, 12), 35), friday.state, { settings: { ...settings, weekend: 100 } })
  assert.equal(equal.target, 6)
  assert.equal(equal.left, 3)
  assert.equal(equal.rate, 60)
  const end = check(week(day(4, 17), 26), friday.state)
  assert.equal(end.rate, 0)
  assert.equal(end.reason, '今日目标已用完')
  assert.equal(end.state.held, false)
  const next = check(week(day(5), 26), end.state)
  assert.equal(next.rate, 60)
})

test('短窗和周进度取更严格一项，两项 50% 仍允许每小时 30 轮', () => {
  const start = check(week(day(4), 38))
  const now = day(4, 12)
  function both(remaining: number) {
    return { ...short(now, remaining), ...week(now, 29) }
  }
  assert.equal(check(both(35), start.state).rate, 30)
  assert.equal(check(both(25), start.state).rate, 10)
  assert.equal(check(both(100), start.state).rate, 30)
  assert.equal(check(short(now, 50)).rate, 60)
  assert.equal(check(short(now, 40)).rate, 40)
  assert.equal(check(short(now, 35)).target, undefined)
  assert.equal(check({ ...short(now, 65), ...week(now, 18) }).rate, 0)
  assert.equal(check({ ...short(now, 15), ...week(now, 65) }).rate, 0)
  assert.equal(check({ ...short(now, 70), denied: true }).rate, 0)
})

test('保留线只认实际余额，刷新到 25% 后才恢复，不继承其他账号的保护状态', () => {
  const at = day()
  const blocked = check(short(at, 20))
  assert.equal(blocked.state.held, true)
  const recovering = check(short(at + 1, 24), blocked.state)
  assert.equal(recovering.rate, 0)
  assert.equal(check(short(at + 2, 25), recovering.state).rate, 10)
  assert.equal(check({ ...short(at + 1, 24), owner: 'b'.repeat(64) }, blocked.state).rate, 8)
  const weekly = check(week(at, 20))
  assert.equal(check(week(at + 1, 24), weekly.state).rate, 0)
  assert.ok(check(week(at + 1, 25), weekly.state).rate > 0)
})

test('在途预占耗完目标只临时等待。取消和同一快照复用不产生额外扣减', () => {
  const snap = week(day(4), 38)
  const held = check(snap, undefined, { pending: 12 })
  assert.equal(held.rate, 0)
  assert.equal(held.reason, '额度已预占')
  assert.equal(held.state.held, false)
  const live = check(snap, held.state, { now: snap.at + 1000 })
  assert.deepEqual(live.state, held.state)
  assert.equal(live.rate, 60)
  assert.equal(live.left, 12)
  const used = check(week(snap.at + 500, 36), live.state)
  assert.equal(used.left, 10)
  const stale = check(snap, used.state, { now: snap.at + 1200 })
  assert.equal(stale.rate, 0)
  assert.equal(stale.state.day?.remaining, 36)
})

test('异常、跨日未刷新、到达重置点都拒绝，移动中的窗口退回单独保护', () => {
  const at = day(4)
  assert.equal(check({ owner, at }).rate, 0)
  for (const invalid of [NaN, Infinity, 101, -1])
    assert.equal(check({ ...week(at, 38), ...short(at, invalid) }).rate, 0)
  assert.equal(check(week(at, 38, at)).rate, 0)
  assert.equal(check(week(at, 38), undefined, { now: day(5) }).rate, 0)
  const normal = check(week(at, 38))
  const moved = check(week(day(4, 1), 35, day(7, 1)), normal.state)
  assert.equal(moved.target, undefined)
  assert.equal(moved.rate, 30)
  assert.equal(check(week(day(4, 2), 35, day(7, 2)), moved.state).rate, 30)
})

test('同一窗口小额返还仅恢复差额，不能重复发放整天目标', () => {
  const open = check(week(day(4), 38))
  const spent = check(week(day(4, 12), 26), open.state)
  assert.equal(spent.rate, 0)
  const refund = check(week(day(4, 13), 27), spent.state)
  assert.equal(refund.target, 12)
  assert.equal(refund.left, 1)
  assert.equal(refund.state.day?.skip, true)
})

test('已知的另一窗口在重置前不能被不完整的回报抹掉', () => {
  const at = day()
  const a = check({ ...short(at, 55), ...week(at, 15) })
  assert.equal(check(short(at + 1, 55), a.state).rate, 0)
  const b = check({ ...short(at, 16), ...week(at, 55) })
  assert.equal(check(week(at + 1, 55), b.state).rate, 0)
  const refreshed = check({ ...short(at + 2, 55), ...week(at + 2, 55) }, b.state)
  assert.ok(refreshed.rate > 0)
  assert.ok(check(week(at + 6 * hour, 55), refreshed.state).rate > 0)
})

test('跨夏令时的完整休息日仍按一天计，每周按本地日期重新分配', () => {
  for (const [month, friday] of [
    [2, 6],
    [9, 30]
  ]) {
    const begin = new Date(2026, month, friday).getTime()
    const saturday = new Date(2026, month, friday + 1).getTime()
    const reset = new Date(2026, month, friday + 3).getTime()
    const fri = check(week(begin, 38, reset))
    assert.equal(fri.target, 12)
    const sat = check(week(saturday, 26, reset), fri.state)
    assert.equal(sat.target, 3)
  }
})

test('首日不完整不训练，隔夜余额相同的日子可用早晚快照学习，隔夜有消耗就留空', () => {
  const start = check(week(day(0, 9), 100))
  const evening = check(week(day(0, 19), 94), start.state)
  const next = check(week(day(1, 9), 94), evening.state)
  assert.deepEqual(next.state.history, [])
  assert.equal(next.target, 74 / 4.5)
  const nextEnd = check(week(day(1, 19), 88), next.state)
  const third = check(week(day(2, 9), 88), nextEnd.state)
  assert.deepEqual(
    third.state.history.map((s) => s.date),
    [day(1)]
  )
  assert.ok(Math.abs(third.state.history[0].bands.reduce((a, b) => a + b, 0) - 6) < 1e-6)
  const thirdEnd = check(week(day(2, 19), 82), third.state)
  const fourth = check(week(day(3, 9), 81), thirdEnd.state)
  const fourthEnd = check(week(day(3, 19), 76), fourth.state)
  const fifth = check(week(day(4, 9), 76), fourthEnd.state)
  assert.deepEqual(
    fifth.state.history.map((s) => s.date),
    [day(1)]
  )
  const fifthEnd = check(week(day(4, 19), 70), fifth.state)
  const sat = check(week(day(5, 9), 70), fifthEnd.state)
  assert.deepEqual(
    sat.state.history.map((s) => s.date),
    [day(1), day(4)]
  )
})

function train(length: number, excludeRest = false) {
  let previous: PaceState | undefined
  for (let i = 0; i < length; i++) {
    const next = day((Math.floor(i / 7) + 1) * 7)
    const rest = i % 7 >= 5
    const opening = 100 - Math.min(i % 7, 5) * 8 - Math.max(0, (i % 7) - 5) * 4
    const spent = rest ? 4 : 8
    // 周末集中在上午六到十点，工作日集中在下午十二到十六点。
    for (const h of [0, 6, 10, 12, 16, 23]) {
      const actual = h >= (rest ? 10 : 16) ? spent : 0
      const snap = week(day(i, h), opening - actual, next)
      previous = check(snap, previous, { exclude: excludeRest && rest }).state
    }
  }
  return previous
}

test('学习满四周才替换手动比例，按工作日和周末各自的消耗时段预测', () => {
  const early = train(27)
  assert.equal(check(week(day(27), 56, day(28)), early).weekend, 25)
  const trained = train(28)
  const monday = check(week(day(28), 100, day(35)), trained)
  assert.equal(monday.weekend, 50)
  assert.equal(monday.target, 80 / 6)
  assert.equal(monday.forecast, 8)
  const afternoon = check(week(day(28, 14), 96, day(35)), monday.state)
  assert.equal(afternoon.forecast, 4)
  const sat = check(week(day(33), 60, day(35)), afternoon.state)
  assert.equal(sat.forecast, 4)
  const noon = check(week(day(33, 12), 56, day(35)), sat.state)
  assert.equal(noon.forecast, 0)
  assert.equal(noon.rate, 60)
  const manual = check(week(day(28), 100, day(35)), trained, {
    settings: { ...settings, auto: false, weekend: 80 }
  })
  assert.equal(manual.weekend, 80)
})

test('受限日不用于学习，训练记录受长度约束，损坏的持久化状态不可恢复', () => {
  const state = train(65, true)!
  assert.equal(check(week(day(65), 84, day(70)), state).weekend, 25)
  assert.ok(state.history.every((s) => [1, 2, 3, 4, 5].includes(new Date(s.date).getDay())))
  assert.ok(state.history.length <= 56)
  for (const invalid of [
    null,
    {},
    { ...state, at: NaN },
    { ...state, history: [null] },
    { ...state, day: { ...state.day, bands: [1, 2] } }
  ]) {
    assert.equal(validPaceState(invalid), false)
  }
})
