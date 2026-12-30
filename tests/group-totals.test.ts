import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Device, DeviceUsage, UsageSummary, UsageTotals } from '../src/protocol.ts'
import { groupToday } from '../src/usage-format.ts'

const day = (overrides: Partial<UsageTotals> = {}): UsageSummary => ({
  turns: 0,
  tokens: 0,
  reported: 0,
  input: 0,
  uncached: 0,
  cached: 0,
  output: 0,
  priced: 0,
  nanoUsd: 0,
  ...overrides,
  blocked: 0,
  models: []
})

const usage = (overrides: Partial<UsageTotals> = {}, paused = false): DeviceUsage => ({
  today: day(overrides),
  yesterday: day(),
  week: day(),
  seven: day(),
  month: day(),
  limit: { weight: 2, daily: 0, paused },
  status: ''
})

const device = (
  id: string,
  overrides: Partial<UsageTotals> | undefined,
  options: { online?: boolean; paused?: boolean; groupId?: string } = {}
): Device => ({
  id,
  name: id,
  online: options.online ?? true,
  access: {},
  groupId: options.groupId,
  usage: overrides === undefined ? undefined : usage(overrides, options.paused)
})

test('按成员原始值先求和后显示，跨过最小显示单位不丢精度', () => {
  const each = {
    turns: 1,
    reported: 1,
    tokens: 4999,
    priced: 4999,
    nanoUsd: 4_999_999
  }
  const a = device('a', each)
  const b = device('b', each)
  // 单看每个成员都低于半个显示单位。
  assert.deepEqual(groupToday([a]), {
    tokens: '今日合计 < 0.01M Token',
    price: '估价 < $0.01'
  })
  // 合计 9998 Token 和 9,999,998 纳美元，先求和后显示为 0.01M 与 $0.01。
  assert.deepEqual(groupToday([a, b]), {
    tokens: '今日合计 0.01M Token',
    price: '估价 $0.01'
  })

  const halfCent = {
    turns: 1,
    reported: 1,
    tokens: 10_000,
    priced: 10_000,
    nanoUsd: 5_000_000
  }
  assert.deepEqual(groupToday([device('c', halfCent), device('d', halfCent)]), {
    tokens: '今日合计 0.02M Token',
    price: '估价 $0.01'
  })
})

test('离线和暂停设备仍计入今日，其他周期用量不计入', () => {
  const each = {
    turns: 1,
    reported: 1,
    tokens: 1_500_000,
    priced: 1_500_000,
    nanoUsd: 200_000_000
  }
  const offline = device('offline', each, { online: false })
  const paused = device('paused', each, { paused: true })
  assert.deepEqual(groupToday([offline, paused]), {
    tokens: '今日合计 3.00M Token',
    price: '估价 $0.40'
  })

  const other = device('other', {})
  other.usage!.yesterday = day({
    turns: 3,
    reported: 3,
    tokens: 9_000_000,
    priced: 3,
    nanoUsd: 999_000_000
  })
  other.usage!.week = day({ turns: 2, reported: 2, tokens: 6_000_000 })
  other.usage!.seven = day({ turns: 4, reported: 4, tokens: 12_000_000 })
  other.usage!.month = day({ turns: 5, reported: 5, tokens: 15_000_000 })
  assert.deepEqual(groupToday([other]), { tokens: '今日未使用', price: '' })
})

test('成员由调用方筛选，函数合计传入的全部成员', () => {
  const each = {
    turns: 1,
    reported: 1,
    tokens: 1_500_000,
    priced: 1_500_000,
    nanoUsd: 200_000_000
  }
  const grouped = device('grouped', each, { groupId: 'g1' })
  const ungrouped = device('ungrouped', each)
  assert.deepEqual(groupToday([grouped, ungrouped]), {
    tokens: '今日合计 3.00M Token',
    price: '估价 $0.40'
  })
})

test('空组和全员无使用显示未使用，价格为空白', () => {
  assert.deepEqual(groupToday([]), { tokens: '今日未使用', price: '' })
  assert.deepEqual(groupToday([device('idle', {})]), { tokens: '今日未使用', price: '' })
  assert.deepEqual(groupToday([device('idle', {}), device('idle2', {})]), {
    tokens: '今日未使用',
    price: ''
  })
})

test('缺少 usage 且无已知用量时显示今日用量未知', () => {
  assert.deepEqual(groupToday([device('missing', undefined)]), {
    tokens: '今日用量未知',
    price: ''
  })
  assert.deepEqual(groupToday([device('missing', undefined), device('idle', {})]), {
    tokens: '今日用量未知',
    price: ''
  })
})

test('部分成员缺少 usage 时，已知的 Token 和金额注明缺口', () => {
  const known = device('known', {
    turns: 1,
    reported: 1,
    tokens: 1_500_000,
    priced: 1_500_000,
    nanoUsd: 200_000_000
  })
  assert.deepEqual(groupToday([known, device('missing', undefined)]), {
    tokens: '今日合计 已知 1.50M Token',
    price: '部分估价 $0.20'
  })

  // 已知成员本身未全部上报时只保留一个「已知」，不重复前缀。
  const partial = device('partial', {
    turns: 2,
    reported: 1,
    tokens: 1_500_000,
    priced: 1_500_000,
    nanoUsd: 200_000_000
  })
  assert.deepEqual(groupToday([partial, device('missing', undefined)]), {
    tokens: '今日合计 已知 1.50M Token',
    price: '部分估价 $0.20'
  })
})

test('未知 Token 用量与缺价分别显示', () => {
  assert.deepEqual(groupToday([device('unknown', { turns: 1, reported: 0, tokens: 0, priced: 0 })]), {
    tokens: '今日合计 Token 未知',
    price: '未估价'
  })
  assert.deepEqual(
    groupToday([device('known', { turns: 2, reported: 1, tokens: 1_000_000, priced: 0 })]),
    { tokens: '今日合计 已知 1.00M Token', price: '未估价' }
  )
  assert.deepEqual(
    groupToday([
      device('partial-price', {
        turns: 1,
        reported: 1,
        tokens: 2_000_000,
        priced: 1_000_000,
        nanoUsd: 100_000_000
      })
    ]),
    { tokens: '今日合计 2.00M Token', price: '部分估价 $0.10' }
  )
  assert.deepEqual(
    groupToday([
      device('full-price', {
        turns: 1,
        reported: 1,
        tokens: 2_000_000,
        priced: 2_000_000,
        nanoUsd: 100_000_000
      })
    ]),
    { tokens: '今日合计 2.00M Token', price: '估价 $0.10' }
  )
})

test('合计不修改原成员统计和传入数组', () => {
  const a = device('a', {
    turns: 1,
    reported: 1,
    tokens: 1_500_000,
    priced: 1_500_000,
    nanoUsd: 200_000_000
  })
  const b = device('b', {
    turns: 2,
    reported: 1,
    tokens: 500_000,
    priced: 0,
    nanoUsd: 0
  })
  const members = Object.freeze([a, b]) as readonly Device[]
  const snapshot = structuredClone(members)
  for (const member of members) {
    Object.freeze(member.usage!.today)
    Object.freeze(member.usage!.yesterday)
    Object.freeze(member.usage!.week)
    Object.freeze(member.usage!.seven)
    Object.freeze(member.usage!.month)
    Object.freeze(member.usage!.limit)
    Object.freeze(member.usage)
    Object.freeze(member.access)
    Object.freeze(member)
  }
  const result = groupToday(members)
  assert.deepEqual(result, {
    tokens: '今日合计 已知 2.00M Token',
    price: '部分估价 $0.20'
  })
  assert.deepEqual(members, snapshot)
})
