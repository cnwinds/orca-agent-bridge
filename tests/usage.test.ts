import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { defaultLimit, defaultUsage, type Device, type UsageSettings } from '../src/protocol.ts'
import { Usage, refill, type Admission } from '../src/core/usage.ts'
import { hour, midnight, Ledger } from '../src/core/usage-store.ts'
import { codexEmailOwner, type QuotaSnapshot } from '../src/core/meter.ts'

const friday = new Date(2026, 11, 25).getTime()
function fixture(t: TestContext, mode: UsageSettings['mode'] = 'fixed', disk = false) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-usage-'))
  const path = disk ? join(dir, 'data', 'usage.sqlite') : ':memory:'
  let now = friday
  const create = () =>
    new Usage(
      path,
      () => {},
      () => now,
      async (ms, signal) => {
        signal.throwIfAborted()
        now += ms
      }
    )
  let gate = create()
  const settings = { ...defaultUsage(), mode }
  if (mode !== 'observe') gate.configure(settings)
  t.after(() => {
    gate.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const request = (device = 'a', options: Partial<Admission> = {}): Admission => ({
    device,
    agent: 'pi',
    model: 'test-a',
    effort: 'high',
    allowed: () => true,
    signal: new AbortController().signal,
    ...options
  })
  const send = async (device = 'a', options: Partial<Admission> = {}) => {
    const result = await gate.admit(request(device, options))
    if (result.id) gate.finish(result.id, device, 'complete')
    return result
  }
  const view = (id = 'a') => {
    const device: Device = { id, name: '工作机', online: true, access: {} }
    const data = gate.view([device])
    assert.equal(data.error, undefined)
    return device.usage!
  }
  const snapshot = (remaining = 38, short = 85, owner = 'account-A'): QuotaSnapshot => ({
    owner,
    at: now,
    short: { remaining: short, reset: now + 5 * hour },
    week: { remaining, reset: midnight(friday, 3) }
  })
  return {
    path,
    request,
    send,
    view,
    settings,
    snapshot,
    get gate() {
      return gate
    },
    get now() {
      return now
    },
    advance(ms: number) {
      now += ms
    },
    restart() {
      gate.close()
      gate = create()
    }
  }
}

test('无配置时按需建库，默认仅统计并跨重启保留，不执行限额', async (t) => {
  const f = fixture(t, 'observe', true)
  assert.equal(f.gate.view([]).settings.mode, 'observe')
  assert.ok(!existsSync(f.path))
  assert.ok((await f.send()).id)
  f.gate.setLimit('a', { daily: 1, weight: 2, paused: true })
  f.restart()
  assert.equal(f.gate.view([]).settings.mode, 'observe')
  assert.ok((await f.send()).id)
  assert.equal(f.view().today.turns, 2)
})

test('首次写入策略失败会回滚建表，重启后可再次初始化', async (t) => {
  const f = fixture(t, 'observe', true)
  const write = t.mock.method(Ledger.prototype, 'put', () => {
    throw Error()
  })
  assert.deepEqual(await f.send(), {})
  write.mock.restore()
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(f.path, { readOnly: true })
  try {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='config'").get(), undefined)
  } finally {
    db.close()
  }
  f.restart()
  assert.ok((await f.send()).id)
})

test('首次建库中断留下的空库能补齐默认策略，已有设备配置时不能擅自取消限速', async (t) => {
  const empty = fixture(t, 'observe', true)
  new Ledger(empty.path).close()
  empty.restart()
  assert.ok((await empty.send()).id)
  empty.restart()
  assert.equal(empty.view().today.turns, 1)

  const partial = fixture(t, 'observe', true)
  const db = new Ledger(partial.path)
  db.put('device:a', { daily: 1, weight: 2, paused: true })
  db.close()
  partial.restart()
  assert.match((await partial.send()).error!, /记录读写失败/)
  assert.equal(partial.gate.own('a'), 'error')
})

test('默认仅统计首次建库失败不阻断请求，目录可用后自动恢复', async (t) => {
  const f = fixture(t, 'observe', true)
  writeFileSync(join(f.path, '..'), '无法作为目录')
  const decision = await f.send()
  assert.equal(decision.error, undefined)
  assert.equal(decision.id, undefined)
  assert.match(f.gate.view([]).error!, /记录读写失败/)
  assert.equal(f.gate.own('a'), 'error')
  rmSync(join(f.path, '..'))
  assert.ok((await f.send()).id)
  assert.equal(f.view().today.turns, 1)
  assert.equal(typeof f.gate.own('a'), 'object')
})

test('仅统计在下一次汇总读取或记账成功后清除相应故障', async (t) => {
  const f = fixture(t, 'observe')
  assert.ok((await f.send()).id)
  const read = t.mock.method(Ledger.prototype, 'summary', () => {
    throw Error()
  })
  assert.equal(f.gate.own('a'), 'error')
  assert.ok(f.gate.view([]).error)
  read.mock.restore()
  assert.equal(typeof f.gate.own('a'), 'object')
  assert.equal(f.gate.view([]).error, undefined)

  const write = t.mock.method(Ledger.prototype, 'start', () => {
    throw Error()
  })
  assert.deepEqual(await f.send(), {})
  assert.equal(f.gate.own('a'), 'error')
  write.mock.restore()
  assert.ok((await f.send()).id)
  assert.equal(f.view().today.turns, 2)
  assert.equal(typeof f.gate.own('a'), 'object')
})

test('固定限速模式写入失败后仍阻止新请求', async (t) => {
  const f = fixture(t, 'fixed')
  const write = t.mock.method(Ledger.prototype, 'start', () => {
    throw Error()
  })
  assert.match((await f.send()).error!, /记录读写失败/)
  write.mock.restore()
  assert.match((await f.send()).error!, /记录读写失败/)
})

test('显式关闭跨重启保留，开启后不落聊天文本、设备名和额外字段，读写错误不静默取消限制', async (t) => {
  const f = fixture(t, 'off', true)
  f.restart()
  assert.equal(f.gate.view([]).settings.mode, 'off')
  assert.equal((await f.send()).id, undefined)
  assert.throws(() => f.gate.configure({ ...f.settings, mode: 'fixed', hourly: 0 }))
  f.gate.configure({ ...f.settings, mode: 'observe' })
  await f.gate.admit({ ...f.request(), ...{ prompt: 'dont-write-this-text' } })
  f.gate.close()
  assert.equal(readFileSync(f.path).includes('dont-write-this-text'), false)
  assert.equal(readFileSync(f.path).includes('工作机'), false)
  writeFileSync(f.path, 'invalid')
  const broken = new Usage(f.path)
  assert.match((await broken.admit(f.request())).error!, /记录读写失败/)
  assert.ok(broken.view([]).error)
  broken.close()
})

test('不同服务和登录共用设备日限，Token 迟到仍归原轮，重载不重置', async (t) => {
  const f = fixture(t, 'smart', true)
  f.gate.setLimit('a', { daily: 2, weight: 2, paused: false })
  const first = await f.send('a', { agent: 'codex', quota: async () => f.snapshot() })
  assert.ok(first.id)
  f.gate.note(first.id, 'a', { total: 123, cached: 11 })
  f.gate.note(first.id, 'a', { total: 4, output: 4 })
  assert.ok((await f.send('a', { agent: 'cursor', model: 'b' })).id)
  assert.match(
    (await f.send('a', { agent: 'codex', quota: async () => f.snapshot(70, 90, 'account-B') })).error!,
    /今天/
  )
  f.restart()
  assert.ok(f.gate.enabled)
  assert.match((await f.send('a', { agent: 'antigravity' })).error!, /今天/)
  assert.ok((await f.send('b')).id)
  const { today, month, seven } = f.view()
  assert.equal(today.tokens, 127)
  assert.equal(today.turns, 2)
  assert.equal(today.reported, 1)
  assert.equal(today.blocked, 2)
  assert.equal(today.models.length, 2)
  assert.deepEqual(today, month)
  assert.deepEqual(today, seven)
  f.advance(24 * hour)
  assert.deepEqual([f.view().today.turns, f.view().seven.turns], [0, 2])
  assert.deepEqual(f.view().yesterday, today)
  assert.ok((await f.send()).id)
})

test('同时请求最后一轮只占一次，崩溃恢复后保持已发，滚动窗口独立于日限', async (t) => {
  const f = fixture(t, 'fixed', true)
  f.gate.configure({ ...f.settings, hourly: 1 })
  const results = await Promise.all(['a', 'b'].map((id) => f.gate.admit(f.request(id))))
  assert.equal(results.filter((r) => r.id).length, 1)
  assert.equal(results.filter((r) => r.error?.includes('限速')).length, 1)
  f.restart()
  assert.match((await f.send('b')).error!, /60 分钟/)
  f.advance(hour)
  assert.ok((await f.send('a')).id)
  assert.equal(f.view().today.turns, 2)
})

test('令牌桶最多突发2轮，空桶等待，变速不提前充满，重启保留余额', async (t) => {
  const f = fixture(t, 'fixed', true)
  assert.ok((await f.send()).id)
  assert.ok((await f.send()).id)
  f.restart()
  assert.match((await f.send()).error!, /1 分钟/)
  f.advance(55_000)
  const times: number[] = []
  assert.ok((await f.send('a', { waiting: (n) => times.push(n) })).id)
  assert.deepEqual(times, [5, 4, 3, 2, 1, 0])
  assert.equal(f.view().today.turns, 3)
  assert.equal(refill({ at: 0, balance: 0, rate: 30 }, 60, 60000).balance, 0.5)
  assert.equal(refill({ at: 0, balance: 2, rate: 60 }, 0, 1).balance, 0)
  assert.equal(refill({ at: 0, balance: 0, rate: 0 }, 60, 1).balance, 1)
})

test('短等待中取消不扣费，等待中暂停或撤权时不发送', async (t) => {
  const f = fixture(t)
  await f.send()
  await f.send()
  f.advance(51000)
  const cancel = new AbortController()
  await assert.rejects(f.send('a', { signal: cancel.signal, waiting: () => cancel.abort() }))
  assert.equal(f.view().today.turns, 2)
  let allowed = true
  assert.match(
    (
      await f.send('a', {
        waiting: () => {
          allowed = false
        },
        allowed: () => allowed
      })
    ).error!,
    /授权/
  )
  assert.equal(f.view().today.turns, 2)
  f.gate.setLimit('a', { ...defaultLimit(), paused: true })
  assert.match((await f.send()).error!, /暂停/)
  assert.equal(f.view().today.turns, 2)
})

test('观察模式缺失额度不阻断，智能模式缺失或过期会拦截，固定模式不请求余额', async (t) => {
  const f = fixture(t, 'observe')
  const r: Partial<Admission> = { agent: 'codex', quota: async () => undefined }
  assert.ok((await f.send('a', r)).id)
  f.gate.configure({ ...f.settings, mode: 'smart' })
  assert.match((await f.send('a', r)).error!, /无法确认/)
  const old = f.snapshot()
  f.advance(301000)
  assert.match((await f.send('b', { ...r, quota: async () => old })).error!, /无法确认/)
  f.gate.configure({ ...f.settings, mode: 'fixed' })
  let read = false
  assert.ok(
    (
      await f.send('a', {
        ...r,
        quota: async () => {
          read = true
          return f.snapshot()
        }
      })
    ).id
  )
  assert.equal(read, false)
})
test('周五目标12，中午只余3，短窗同时50%不重复减速，共享账号一并保护', async (t) => {
  const f = fixture(t, 'smart')
  const alias = codexEmailOwner('A@example.invalid')
  f.gate.quota(f.snapshot(), alias)
  assert.equal(f.gate.view([]).groups[0].target, 12)
  f.advance(12 * hour)
  const q = f.snapshot(29, 35)
  f.gate.quota(q, alias)
  const summary = f.gate.view([]).groups[0]
  assert.deepEqual([summary.left, summary.rate], [3, 30])
  f.advance(1000)
  f.gate.quota(f.snapshot(19), alias)
  assert.equal(f.gate.eligible('A@example.invalid'), false)
  assert.equal(f.gate.eligible('other@example.invalid'), true)
  assert.match(
    (await f.send('b', { agent: 'codex', model: 'different', quota: async () => q })).error!,
    /保留线/
  )
})
test('同设备可同时执行多轮并逐轮计入每日上限，可控模型步骤分别受限', async (t) => {
  const f = fixture(t)
  f.gate.configure({ ...f.settings, steps: 2 })
  f.gate.setLimit('a', { ...defaultLimit(), daily: 2 })
  const x = await f.gate.admit(f.request())
  assert.ok(x.id)
  const y = await f.gate.admit(f.request())
  assert.ok(y.id, '另一个会话可以同时执行')
  assert.notEqual(x.id, y.id)
  assert.match((await f.send()).error!, /额度已用完/)
  f.gate.beforeStep(y.id, 'a', 1)
  f.gate.beforeStep(x.id, 'a', 1)
  f.gate.beforeStep(x.id, 'a', 2)
  assert.throws(() => f.gate.beforeStep(x.id, 'a', 3))
  f.gate.finish(x.id, 'a', 'interrupted')
  f.gate.beforeStep(y.id, 'a', 2)
  f.gate.finish(y.id, 'a', 'interrupted')
  assert.equal(f.view().today.reported, 0)
})
test('跨月与跨周只累计对应时间范围，保留九十个自然日', async (t) => {
  const f = fixture(t, 'observe', true)
  await f.send()
  f.advance(7 * 24 * hour)
  await f.send()
  assert.equal(f.view().month.turns, 1)
  assert.equal(f.view().seven.turns, 1)
  f.advance(90 * 24 * hour)
  await f.send()
  f.gate.close()
  const ledger = new Ledger(f.path)
  assert.equal(ledger.turns('a', friday), 1)
  assert.equal(ledger.summary('a', f.now, defaultLimit(), '').today.turns, 1)
  ledger.close()
})

test('五个用量周期按本地日历分界，跨年按周一重置，轮数、模型、费用和拦截分别归集', (t) => {
  const db = new Ledger(':memory:')
  t.after(() => db.close())
  const now = new Date(2027, 0, 1, 12).getTime() // 周五
  const request = { device: 'a', agent: 'codex' as const, model: 'gpt-6.3-astra', effort: 'high' }
  const record = (at: number, amount: number) => {
    const id = db.start(request, 'p', at)
    db.note(id, { total: amount, input: amount, cached: 0, output: 0 })
    db.finish(id, 'complete')
  }
  record(midnight(now, -6) - 1, 100)
  record(midnight(now, -6), 1000)
  record(midnight(now, -4) - 1, 2000)
  record(midnight(now, -4), 3000)
  record(midnight(now, -1), 4000)
  record(midnight(now) - 1, 5000)
  db.start(request, 'p', midnight(now) - 1, true)
  record(midnight(now), 6000)
  record(midnight(now, 1), 7000)
  const stats = db.summary('a', now, defaultLimit(), '')
  for (const [span, turns, amount, blocked] of [
    ['today', 1, 6000, 0],
    ['yesterday', 2, 9000, 1],
    ['week', 4, 18000, 1],
    ['seven', 6, 21000, 1],
    ['month', 1, 6000, 0]
  ] as const) {
    const s = stats[span]
    assert.deepEqual([s.turns, s.tokens, s.blocked], [turns, amount, blocked], span)
    assert.equal(s.priced, amount)
    assert.equal(s.nanoUsd, amount * 8000)
    assert.equal(s.models.length, 1)
    assert.equal(s.models[0].nanoUsd, s.nanoUsd)
  }
  const sunday = db.summary('a', midnight(now, 2), defaultLimit(), '')
  assert.deepEqual(sunday.week, sunday.seven)
  const monday = db.summary('a', midnight(now, 3), defaultLimit(), '')
  assert.equal(monday.week.turns, 0)
  assert.equal(monday.seven.turns, 4)
  assert.equal(monday.month.turns, 2)
})

test('竞争期间按权重留份额，其他设备空闲后可借用', async (t) => {
  const f = fixture(t)
  f.gate.configure({ ...f.settings, hourly: 4 })
  f.gate.setLimit('a', { ...defaultLimit(), weight: 1 })
  f.gate.setLimit('b', { ...defaultLimit(), weight: 3 })
  assert.ok((await f.send('a')).id)
  f.advance(15 * 60000)
  assert.ok((await f.send('b')).id)
  assert.match((await f.send('a')).error!, /限速/)
  assert.ok((await f.send('b')).id)
  f.advance(15 * 60000)
  assert.ok((await f.send('a')).id)
})
test('仅统计保留暂停配置但不阻断，重新启用限制立即生效', async (t) => {
  const f = fixture(t, 'observe')
  f.gate.setLimit('a', { daily: 1, weight: 2, paused: true })
  for (let i = 0; i < 3; i++) assert.ok((await f.send('a')).id)
  f.gate.configure({ ...f.settings, mode: 'smart' })
  assert.match((await f.send()).error!, /暂停/)
  assert.deepEqual([f.view().today.turns, f.view().today.blocked], [3, 1])
})
test('配置变化重算限速，新快照覆盖缓存，不对旧余额重复扣在途轮次', async (t) => {
  const f = fixture(t, 'smart')
  const cached = f.snapshot(38, 35)
  f.gate.quota(cached)
  f.gate.configure({ ...f.settings, hourly: 50 })
  assert.equal(f.gate.view([]).groups[0].rate, 25)
  f.gate.quota({ ...cached, denied: true })
  assert.match((await f.send('a', { agent: 'codex', quota: async () => cached })).error!, /限制/)
})
