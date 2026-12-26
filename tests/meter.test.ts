import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CodexQuota, CodexUsage, codexEmailOwner, textUsage, type Counts } from '../src/core/meter.ts'

const now = 1_800_000_000_000
const login = { account: { type: 'chatgpt', email: 'Local@example.test' } }
const account = { ...login, workspaceRouting: { chatgptAccountId: 'workspace-A' } }
const short = { usedPercent: 77, windowDurationMins: 300, resetsAt: now / 1000 + 500 }
const week = { usedPercent: 18, windowDurationMins: 10080, resetsAt: now / 1000 + 90000 }
const read = { rateLimits: { limitId: 'codex', primary: short, secondary: week } }

test('Codex 优先核对工作区，只有未提供账号标识时才以邮箱归组', () => {
  const q = new CodexQuota()
  assert.equal(q.snapshot(read, false, now), undefined)
  assert.ok(q.verify(login))
  assert.equal(q.snapshot(read, true, now), undefined)
  const hash = codexEmailOwner('  LOCAL@EXAMPLE.test ')
  assert.match(hash, /^[0-9a-f]{64}$/)
  assert.equal(codexEmailOwner('invalid'), '')
  assert.equal(q.snapshot(read, false, now)?.owner, hash)
  q.invalidate()
  assert.equal(q.snapshot(read, true, now + 1), undefined)
  assert.ok(q.verify(account))
  const snap = q.snapshot({ ...read, accountId: 'workspace-A' }, false, now)
  assert.ok(snap)
  assert.notEqual(snap.owner, hash)
  assert.doesNotMatch(JSON.stringify(snap), /workspace-A|example\.test/i)
  assert.equal(q.snapshot({ ...read, accountId: 'workspace-B' }, false, now), undefined)
  assert.ok(!q.verify({ ...login, workspaceRouting: { chatgptAccountId: 'workspace-B' } }))
  assert.ok(!q.verify({ account: { type: 'chatgpt', email: 'Other@example.test' } }))
  assert.ok(!q.verify({ account: { type: 'apiKey' } }))
  const second = new CodexQuota()
  second.verify(login)
  assert.equal(second.snapshot({ ...read, accountId: 'workspace-A' }, false, now)?.owner, snap.owner)
})

test('Codex 双视图只读主组，按窗口长度识别，未知组和失效窗口不能掩盖缺口', () => {
  const q = new CodexQuota()
  q.verify(account)
  const data = {
    rateLimits: read.rateLimits,
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', primary: week, secondary: { ...short, usedPercent: 35 } },
      other: { limitId: 'other', primary: { ...short, usedPercent: 99 } }
    }
  }
  const result = q.snapshot(data, false, now)
  assert.deepEqual(result?.short, { remaining: 65, reset: short.resetsAt * 1000 })
  assert.deepEqual(result?.week, { remaining: 82, reset: week.resetsAt * 1000 })
  assert.equal(
    q.snapshot({ ...read, rateLimitsByLimitId: { other: data.rateLimitsByLimitId.other } }, false, now),
    undefined
  )
  for (const primary of [
    week,
    [],
    { ...short, resetsAt: now / 1000 },
    { ...short, windowDurationMins: 1 },
    { ...short, usedPercent: 101 }
  ]) {
    assert.equal(q.snapshot({ rateLimits: { ...read.rateLimits, primary } }, false, now), undefined)
  }
})

test('稀疏通知不续期另一窗口，禁止决定只能经明确解除后放行', () => {
  const q = new CodexQuota()
  q.verify(account)
  const a = q.snapshot(read, false, now)
  assert.ok(!a?.denied)
  const newer = { rateLimits: { primary: { ...short, usedPercent: 90 }, secondary: null } }
  const b = q.snapshot(newer, true, now + 10)
  assert.equal(b?.week?.remaining, 82)
  assert.equal(b?.short?.remaining, 10)
  assert.equal(b?.at, now)
  assert.ok(!b?.denied)
  const denied = q.snapshot({ ...newer, ordinaryUsageAllowed: false }, true, now + 11)
  assert.ok(denied?.denied)
  assert.equal(denied.at, now + 11)
  assert.ok(q.snapshot({ ...read, ordinaryUsageAllowed: null }, false, now + 12)?.denied)
  assert.ok(!q.snapshot({ ...read, ordinaryUsageAllowed: true }, false, now + 14)?.denied)
  assert.ok(q.snapshot({ rateLimits: { spendControlReached: true } }, true, now + 15)?.denied)
  assert.ok(q.snapshot(read, false, now + 16)?.denied)
  assert.ok(
    !q.snapshot({ rateLimits: { ...read.rateLimits, spendControlReached: false } }, false, now + 17)
      ?.denied
  )
  assert.ok(
    q.snapshot(
      { rateLimits: { rateLimitReachedType: 'workspace_member_credits_depleted' } },
      true,
      now + 18
    )?.denied
  )
})

test('Codex 累计值回退、缺失、迟到或跳过一轮均不得把旧用量算给下一轮', () => {
  const events: Counts[] = []
  const tracker = new CodexUsage()
  const cb = (c: Counts) => events.push(c)
  tracker.bind('first', cb)
  tracker.update('first', { total: { totalTokens: 42 } })
  tracker.update('first', { total: { totalTokens: 30 } })
  tracker.update('first', { total: { totalTokens: 42 } })
  tracker.bind('second', cb)
  tracker.bind('third', cb)
  tracker.update('third', { total: { totalTokens: 60 }, last: { totalTokens: 4 } })
  tracker.update('second', { total: { totalTokens: 56 } })
  tracker.update('third', { total: { totalTokens: 61 } })
  tracker.update('third', { total: { totalTokens: NaN } })
  tracker.bind('fourth', cb)
  tracker.bind('fifth', cb)
  tracker.update('fifth', { total: { totalTokens: 100 } })
  tracker.update('fifth', { total: { totalTokens: 106 } })
  assert.deepEqual(events, [
    { total: 42, aggregate: true },
    { total: 4 },
    { total: 1, aggregate: true },
    { total: 6, aggregate: true }
  ])
})

test('文本适配器缺报、负数和异常计数保持未知，缓存读写只纳入一次', () => {
  assert.equal(textUsage(undefined, 'pi'), undefined)
  assert.equal(textUsage({ input: 2 }, 'pi'), undefined)
  assert.equal(textUsage({ input: 0, output: 0, totalTokens: 0 }, 'pi'), undefined)
  assert.equal(textUsage({ inputTokens: 3, outputTokens: -1 }, 'cursor'), undefined)
  assert.equal(textUsage({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }, 'cursor'), undefined)
  assert.deepEqual(
    textUsage({ input: 4, cacheRead: 8, cacheWrite: 3, output: 1, totalTokens: 16 }, 'pi'),
    { input: 15, cached: 8, write: 3, output: 1, total: 16 }
  )
})
