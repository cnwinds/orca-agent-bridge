import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  defaultUsage,
  usagePeriods,
  type OwnUsage,
  type Provider,
  type UsageSettings
} from '../src/protocol.ts'
import { Usage } from '../src/core/usage.ts'
import { readUsage, watchUsage } from '../src/core/own-usage.ts'
import type { Link } from '../src/core/transport.ts'

function fakeLink(id: string) {
  const sent: unknown[] = []
  const closers: (() => void)[] = []
  let closed = false
  const link: Link = {
    id,
    name: '工作机',
    send(data) {
      if (closed) throw Error('连接已关闭')
      sent.push(data)
    },
    close() {
      if (closed) return
      closed = true
      for (const cb of closers.splice(0)) cb()
    },
    onMessage() {},
    onClose(cb) {
      if (closed) cb()
      else closers.push(cb)
    }
  }
  return { link, sent, close: () => link.close() }
}

function fixture(t: TestContext, mode: UsageSettings['mode'] = 'fixed') {
  let now = new Date(2026, 11, 25, 12, 0, 0).getTime()
  const usage = new Usage(
    ':memory:',
    () => {},
    () => now
  )
  if (mode !== 'off') usage.configure({ ...defaultUsage(), mode })
  t.after(() => usage.close())
  const send = async (device: string, agent: Provider = 'pi', model = 'demo/a') => {
    const result = await usage.admit({
      device,
      agent,
      model,
      effort: 'high',
      allowed: () => true,
      signal: new AbortController().signal
    })
    assert.ok(result.id, result.error)
    return result.id!
  }
  return {
    usage,
    send,
    setNow(value: number) {
      now = value
    }
  }
}

type Packet = { kind: 'ownUsage'; usage: OwnUsage }
type UsageData = Record<string, any>

function dataOf(packet: unknown): UsageData {
  const usage = (packet as Packet).usage
  assert.equal(typeof usage, 'object')
  assert.notEqual(usage, null)
  return usage as UsageData
}

test('首次推送只含本设备五周期和白名单字段', async (t) => {
  const f = fixture(t)
  const a = await f.send('dev-a', 'pi', 'demo/a')
  f.usage.note(a, 'dev-a', { total: 120, input: 100, cached: 40, output: 20 })
  f.usage.finish(a, 'dev-a', 'complete')
  const b = await f.send('dev-b', 'cursor', 'demo/b')
  f.usage.note(b, 'dev-b', { total: 50, output: 50 })
  f.usage.finish(b, 'dev-b', 'complete')

  const linkA = fakeLink('dev-a')
  const linkB = fakeLink('dev-b')
  t.after(() => {
    linkA.close()
    linkB.close()
  })
  watchUsage(linkA.link, f.usage)
  watchUsage(linkB.link, f.usage)
  assert.equal(linkA.sent.length, 1)
  assert.equal(linkB.sent.length, 1)

  const packetA = linkA.sent[0] as Packet
  assert.deepEqual(Object.keys(packetA).sort(), ['kind', 'usage'])
  assert.equal(packetA.kind, 'ownUsage')
  const usageA = dataOf(packetA)
  assert.deepEqual(Object.keys(usageA).sort(), usagePeriods.map((p) => p.value).sort())
  assert.deepEqual(Object.keys(usageA.today).sort(), [
    'blocked',
    'cached',
    'input',
    'models',
    'nanoUsd',
    'output',
    'priced',
    'reported',
    'tokens',
    'turns',
    'uncached'
  ])
  assert.equal(usageA.today.turns, 1)
  assert.equal(usageA.today.tokens, 120)
  assert.equal(usageA.today.models.length, 1)
  assert.deepEqual(Object.keys(usageA.today.models[0]).sort(), [
    'agent',
    'cached',
    'effort',
    'input',
    'model',
    'nanoUsd',
    'output',
    'priced',
    'reported',
    'tokens',
    'turns',
    'uncached'
  ])
  assert.equal(usageA.today.models[0].model, 'demo/a')
  assert.equal(JSON.stringify(packetA).includes('dev-b'), false)
  assert.equal(JSON.stringify(packetA).includes('demo/b'), false)
  assert.equal('limit' in usageA, false)
  assert.equal('status' in usageA, false)

  const packetB = linkB.sent[0] as Packet
  const usageB = dataOf(packetB)
  assert.equal(usageB.today.turns, 1)
  assert.equal(usageB.today.tokens, 50)
  assert.equal(usageB.today.models[0].model, 'demo/b')
  assert.equal(JSON.stringify(packetB).includes('dev-a'), false)
  assert.equal(JSON.stringify(packetB).includes('demo/a'), false)
})

test('变化只广播给对应设备，主动刷新去重，跨日刷新更新周期', async (t) => {
  const f = fixture(t)
  const linkA = fakeLink('a')
  const linkB = fakeLink('b')
  t.after(() => {
    linkA.close()
    linkB.close()
  })
  const refreshA = watchUsage(linkA.link, f.usage)
  watchUsage(linkB.link, f.usage)
  assert.equal(linkA.sent.length, 1)
  assert.equal(linkB.sent.length, 1)
  refreshA()
  refreshA()
  assert.equal(linkA.sent.length, 1)

  const first = await f.send('a')
  f.usage.note(first, 'a', { total: 10 })
  f.usage.finish(first, 'a', 'complete')
  assert.ok(linkA.sent.length > 1)
  assert.equal(dataOf(linkA.sent.at(-1)).today.tokens, 10)
  assert.equal(linkB.sent.length, 1)

  const count = linkA.sent.length
  const other = await f.send('b')
  f.usage.note(other, 'b', { total: 77 })
  f.usage.finish(other, 'b', 'complete')
  assert.equal(linkA.sent.length, count)
  assert.ok(linkB.sent.length > 1)

  f.setNow(new Date(2026, 11, 26, 0, 0, 5).getTime())
  refreshA()
  assert.equal(linkA.sent.length, count + 1)
  const next = dataOf(linkA.sent.at(-1))
  assert.equal(next.today.turns, 0)
  assert.equal(next.today.tokens, 0)
  assert.equal(next.yesterday.turns, 1)
  assert.equal(next.yesterday.tokens, 10)
  assert.equal(next.week.turns, 1)
  assert.equal(next.seven.turns, 1)
  assert.equal(next.month.turns, 1)
  refreshA()
  assert.equal(linkA.sent.length, count + 1)
})

test('到零点自动刷新', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const f = fixture(t)
  f.setNow(new Date(2026, 11, 25, 23, 59, 30).getTime())
  const id = await f.send('a')
  f.usage.note(id, 'a', { total: 12 })
  f.usage.finish(id, 'a', 'complete')
  const link = fakeLink('a')
  t.after(() => link.close())
  watchUsage(link.link, f.usage)
  assert.equal(link.sent.length, 1)
  assert.equal(dataOf(link.sent[0]).today.turns, 1)
  f.setNow(new Date(2026, 11, 26, 0, 0, 1).getTime())
  t.mock.timers.tick(30000)
  assert.equal(link.sent.length, 2)
  const next = dataOf(link.sent[1])
  assert.equal(next.today.turns, 0)
  assert.equal(next.yesterday.turns, 1)
  assert.equal(next.yesterday.tokens, 12)
})

test('统计关闭、重新开启和缺少统计实例', async (t) => {
  const f = fixture(t, 'off')
  const link = fakeLink('a')
  t.after(() => link.close())
  watchUsage(link.link, f.usage)
  assert.deepEqual(link.sent[0], { kind: 'ownUsage', usage: 'off' })

  f.usage.configure({ ...defaultUsage(), mode: 'fixed' })
  assert.equal(link.sent.length, 2)
  assert.equal(dataOf(link.sent[1]).today.turns, 0)

  f.usage.configure({ ...defaultUsage(), mode: 'off' })
  assert.deepEqual(link.sent.at(-1), { kind: 'ownUsage', usage: 'off' })

  const bare = fakeLink('a')
  t.after(() => bare.close())
  const refresh = watchUsage(bare.link)
  assert.deepEqual(bare.sent, [{ kind: 'ownUsage', usage: 'off' }])
  refresh()
  assert.equal(bare.sent.length, 1)
})

test('存储错误推送 error', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-own-usage-'))
  const path = join(dir, 'usage.sqlite')
  writeFileSync(path, 'invalid')
  const usage = new Usage(path)
  t.after(() => {
    usage.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  assert.equal(usage.own('a'), 'error')
  const link = fakeLink('a')
  t.after(() => link.close())
  const refresh = watchUsage(link.link, usage)
  assert.deepEqual(link.sent, [{ kind: 'ownUsage', usage: 'error' }])
  refresh()
  assert.equal(link.sent.length, 1)
})

test('关闭连接后停止订阅和刷新', async (t) => {
  const f = fixture(t)
  const id = await f.send('a')
  f.usage.note(id, 'a', { total: 5 })
  f.usage.finish(id, 'a', 'complete')
  const link = fakeLink('a')
  const refresh = watchUsage(link.link, f.usage)
  assert.equal(link.sent.length, 1)
  link.close()
  const second = await f.send('a')
  f.usage.note(second, 'a', { total: 6 })
  f.usage.finish(second, 'a', 'complete')
  refresh()
  assert.equal(link.sent.length, 1)

  const closed = fakeLink('a')
  closed.close()
  const closedRefresh = watchUsage(closed.link, f.usage)
  closedRefresh()
  assert.equal(closed.sent.length, 0)

  const fresh = fakeLink('a')
  t.after(() => fresh.close())
  watchUsage(fresh.link, f.usage)
  assert.equal(fresh.sent.length, 1)
  assert.equal(dataOf(fresh.sent[0]).today.turns, 2)
})

test('发送失败时清理订阅', async (t) => {
  const f = fixture(t)
  const calls: unknown[] = []
  const link: Link = {
    id: 'a',
    name: '工作机',
    send(data) {
      calls.push(data)
      throw Error('连接已关闭')
    },
    close() {},
    onMessage() {},
    onClose() {}
  }
  watchUsage(link, f.usage)
  assert.equal(calls.length, 1)
  const id = await f.send('a')
  f.usage.note(id, 'a', { total: 1 })
  f.usage.finish(id, 'a', 'complete')
  assert.equal(calls.length, 1)
})

function sampleTotals(overrides: Record<string, unknown> = {}) {
  return {
    turns: 1,
    tokens: 10,
    reported: 1,
    input: 6,
    uncached: 2,
    cached: 4,
    output: 4,
    priced: 10,
    nanoUsd: 5,
    ...overrides
  }
}
function sampleModel(overrides: Record<string, unknown> = {}) {
  return { agent: 'pi', model: 'demo/a', effort: 'high', ...sampleTotals(), ...overrides }
}
function sampleSummary(overrides: Record<string, unknown> = {}) {
  return { ...sampleTotals(), blocked: 0, models: [sampleModel()], ...overrides }
}
function sampleUsage() {
  return Object.fromEntries(usagePeriods.map(({ value }) => [value, sampleSummary()]))
}

test('readUsage 验证并白名单复制五周期用量', () => {
  const clean = sampleUsage()
  const raw = {
    kind: 'ownUsage',
    secret: 'dont-copy',
    usage: {
      ...Object.fromEntries(
        usagePeriods.map(({ value }) => [
          value,
          { ...sampleSummary(), extra: 'drop', models: [{ ...sampleModel(), extra: 'drop' }] }
        ])
      ),
      extra: 'drop'
    }
  }
  const result = readUsage(raw)
  assert.deepEqual(result, clean)
  assert.notEqual(result, raw.usage)
  assert.equal(JSON.stringify(result).includes('drop'), false)
  assert.equal(JSON.stringify(result).includes('dont-copy'), false)
  assert.equal('extra' in (raw.usage as Record<string, unknown>), true)

  assert.equal(readUsage({ usage: 'off' }), 'off')
  assert.equal(readUsage({ usage: 'error' }), 'error')
  assert.equal(readUsage({ usage: 'on' }), undefined)
  assert.equal(readUsage({ usage: 1 }), undefined)
  assert.equal(readUsage(null), undefined)
  assert.equal(readUsage([]), undefined)
  assert.equal(readUsage({}), undefined)
  assert.equal(readUsage('off'), undefined)

  const missing = sampleUsage()
  delete missing.month
  assert.equal(readUsage({ usage: missing }), undefined)

  const control = 'a' + String.fromCharCode(0) + 'b'
  for (const bad of [
    { tokens: -1 },
    { turns: 1.5 },
    { reported: Number.NaN },
    { nanoUsd: Number.POSITIVE_INFINITY },
    { cached: '4' },
    { input: null },
    { blocked: -1 },
    { blocked: true },
    { models: 'none' },
    { models: Array(101).fill(sampleModel()) },
    { models: [sampleModel({ agent: 'unknown' })] },
    { models: [sampleModel({ agent: 1 })] },
    { models: [sampleModel({ model: 1 })] },
    { models: [sampleModel({ effort: control })] },
    { models: [sampleModel({ output: -2 })] },
    { models: [sampleModel({ priced: 0.5 })] }
  ]) {
    assert.equal(readUsage({ usage: { ...sampleUsage(), today: sampleSummary(bad) } }), undefined)
  }
  assert.equal(
    readUsage({
      usage: { ...sampleUsage(), today: sampleSummary({ models: [sampleModel({ agent: undefined })] }) }
    }),
    undefined
  )
})
