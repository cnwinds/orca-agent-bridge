import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { chmodSync, mkdtempSync, realpathSync, rmSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Usage } from '../src/core/usage.ts'
import type { Device } from '../src/protocol.ts'
import { usageCommand } from '../scripts/headless-usage.ts'

const first = 'a'.repeat(64)
const second = 'b'.repeat(64)
const key = first.slice(0, 12)
function devices(): Device[] {
  return [first, second].map((id, i) => ({
    id,
    access: { pi: '*' },
    name: i ? '家用机' : '公司机',
    online: true
  }))
}
function run(usage: Usage, line: string, rows = devices()) {
  return usageCommand(usage, rows, line.split(/\s+/))
}
function submit(usage: Usage, device: string) {
  return usage.admit({
    device,
    agent: 'pi',
    model: 'demo/local',
    effort: 'high',
    signal: new AbortController().signal,
    allowed: () => true
  })
}

test('无界面中心默认仅统计，重启后沿用模式、设备限额和统计', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-headless-usage-')))
  const dir = join(root, 'usage')
  const path = join(dir, 'usage.sqlite')
  let usage = new Usage(path)
  t.after(() => {
    usage.close()
    rmSync(root, { force: true, recursive: true, maxRetries: 3 })
  })
  assert.equal(existsSync(dir), false)
  assert.match(run(usage, 'usage'), /仅统计，不拦截/)
  assert.match(run(usage, 'usage off'), /已关闭/)
  assert.match(run(usage, 'limit ' + key + ' daily=2'), /请先开启/)
  assert.match(run(usage, 'usage smart hourly=0'), /未保存/)
  assert.match(run(usage, 'usage smart reserve=30 weekend=35 hourly=48 steps=7 auto=off'), /自动学习 关/)
  assert.ok(existsSync(path))
  if (process.platform !== 'win32') {
    assert.equal(statSync(dir).mode & 0o7777, 0o700)
    assert.equal(statSync(path).mode & 0o7777, 0o600)
  }
  assert.match(run(usage, 'usage fixed'), /每小时 48 轮/)
  assert.match(run(usage, 'limit ' + key.toUpperCase() + ' daily=1 weight=3'), /日限 1 · 权重 3/)
  const { id } = await submit(usage, first)
  assert.ok(id)
  usage.note(id, first, { total: 17 })
  usage.finish(id, first, 'complete')
  assert.match((await submit(usage, first)).error!, /今天/)
  const other = await submit(usage, second)
  assert.ok(other.id)
  usage.finish(other.id, second, 'complete')
  const summary = run(usage, 'usage')
  assert.match(summary, /公司机 · 今日 1 轮 · < 0\.01M Token/)
  assert.match(summary, /家用机 · 今日 1 轮 · Token 未知/)
  assert.doesNotMatch(summary, /demo\/local/)
  run(usage, 'limit ' + key + ' paused=on')
  usage.close()
  // 模拟旧版 SQLite 在默认 umask 下生成的库，重开后仍须保留策略与历史。
  if (process.platform !== 'win32') chmodSync(path, 0o644)
  usage = new Usage(path)
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o7777, 0o600)
  const details = run(usage, 'usage ' + key)
  assert.match(details, /日限 1 · 权重 3 · 已设置暂停/)
  assert.match(details, /昨日 · 0 轮/)
  assert.match(details, /本周 · 1 轮 · < 0\.01M Token/)
  assert.match(details, /7日 · 1 轮 · < 0\.01M Token/)
  assert.match(details, /本月 · 1 轮 · < 0\.01M Token/)
  assert.match(details, /未返回 Token 明细 · 未估价/)
  assert.match(details, /拦截 1 次/)
  assert.match(details, /pi · demo\/local · high/)
  assert.doesNotMatch(details, /家用机/)
  assert.ok(!details.includes(first))
  assert.match((await submit(usage, first)).error!, /暂停/)
  run(usage, 'usage off')
  assert.match(run(usage, 'usage observe'), /仅统计，不拦截/)
  assert.equal((await submit(usage, first)).error, undefined)
  run(usage, 'usage smart')
  assert.deepEqual(usage.view([]).settings, {
    mode: 'smart',
    hourly: 48,
    reserve: 30,
    weekend: 35,
    auto: false,
    steps: 7
  })
})

test('无界面中心拒绝权限之外的设置项、重复项、异常数值和不唯一的设备编号', (t) => {
  const usage = new Usage()
  t.after(() => usage.close())
  run(usage, 'usage smart')
  const before = run(usage, 'usage')
  for (const line of [
    'usage off unexpected',
    'usage fixed hourly=1 hourly=2',
    'usage fixed hourly=900',
    'usage fixed __proto__=on',
    'usage smart auto=1',
    'usage smart auto=off reserve=-1',
    'usage smart weekly=20',
    'limit ' + key + ' daily=2 paused=1',
    'limit ' + key + ' daily=2 daily=3',
    'limit ' + key + ' daily=2 weight=4',
    'limit ' + key + ' paused=on reserve=10',
    'limit aaa paused=on'
  ]) {
    run(usage, line)
    assert.equal(run(usage, 'usage'), before, line)
  }
  const rows = devices()
  rows[1].id = key + 'b'.repeat(52)
  assert.match(run(usage, 'limit ' + key + ' daily=70', rows), /核对/)
  assert.equal(run(usage, 'usage'), before)
})

test('无界面终端按共享额度组显示短窗、周窗与动态速率，不打印账号标识', (t) => {
  const now = new Date(2026, 0, 9).getTime()
  const usage = new Usage(
    ':memory:',
    () => {},
    () => now
  )
  t.after(() => usage.close())
  run(usage, 'usage smart')
  const owner = 'c'.repeat(64)
  usage.quota({
    owner,
    at: now,
    short: { remaining: 35, reset: now + 10000 },
    week: { remaining: 38, reset: new Date(2026, 0, 12).getTime() }
  })
  const summary = run(usage, 'usage')
  assert.match(summary, /5 小时余 35% · 周余 38%/)
  assert.match(summary, /今日余 12\.00 \/ 12\.00 个百分点/)
  assert.match(summary, /30 轮\/小时/)
  assert.ok(!summary.includes(owner))
})
