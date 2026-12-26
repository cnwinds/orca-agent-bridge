import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexUsage, type Counts } from '../src/core/meter.ts'
import { estimateCost, estimateNanoUsd } from '../src/core/pricing.ts'
import { Ledger, midnight } from '../src/core/usage-store.ts'
import { defaultLimit } from '../src/protocol.ts'
import { breakdown, estimate, millions, percent, tokens } from '../src/usage-format.ts'

const now = Date.UTC(2026, 11, 25, 2)
const model = 'gpt-6.3-astra'
const request = { device: 'a', agent: 'codex' as const, model, effort: 'high' }
const report = { input: 200000, cached: 150000, output: 10000, reasoning: 4000, total: 210000 }

test('按 API 标准价区分输入、缓存读写和输出，长上下文门槛含缓存，缺报不套价格', () => {
  const cost = (c: Counts) => estimateNanoUsd(model, c, now)
  assert.equal(cost(report), 860000000)
  assert.equal(cost({ ...report, write: 10000 }), 880000000)
  const atLimit = { input: 272000, cached: 270000, output: 1000, total: 273000 }
  assert.equal(cost(atLimit), 164000000)
  const long = { ...atLimit, input: 272001, total: 273001 }
  assert.equal(cost(long), 308016000)
  assert.equal(cost({ ...long, aggregate: true }), undefined)
  assert.equal(cost({ ...report, cached: undefined }), undefined)
  assert.equal(cost({ ...report, cached: 200001 }), undefined)
  assert.equal(cost({ ...report, write: 50001 }), undefined)
  assert.equal(cost({ ...report, total: 210001 }), undefined)
  assert.equal(estimateNanoUsd('local/gpt-6.3-astra-preview', report, now), undefined)
  assert.equal(estimateNanoUsd('custom/glm-5.3-flash', report, now), 17000000)
  assert.equal(estimateNanoUsd('claude-opus-5-6', { ...report, write: 10000 }, now), 440000000)
  assert.equal(estimateNanoUsd('deepseek-v4.1-flash', report, now), 27900000)
  assert.equal(estimateNanoUsd('deepseek-flash', report, now + 86400000), 13950000)
})

test('同轮多个短请求不触发长上下文加价，去重、跨周期、跨设备与混合价格覆盖', (t) => {
  const ledger = new Ledger(':memory:')
  t.after(() => ledger.close())
  const stats = () => ledger.summary('a', now, defaultLimit(), '')
  const id = ledger.start(request, 'p', now)
  const codex = new CodexUsage()
  codex.bind('one', (c) => ledger.note(id, c))
  const data = (n: number) => ({
    totalTokens: n * report.total,
    inputTokens: n * report.input,
    cachedInputTokens: n * report.cached,
    outputTokens: n * report.output,
    reasoningOutputTokens: n * report.reasoning
  })
  for (const n of [1, 1, 2]) codex.update('one', { total: data(n), last: data(1) })
  ledger.finish(id, 'complete')
  const other = ledger.start({ ...request, device: 'b' }, 'p', now)
  ledger.note(other, report)
  const denied = ledger.start(request, 'p', now, true)
  ledger.note(denied, report)
  const { today } = stats()
  assert.equal(today.turns, 1)
  assert.equal(today.blocked, 1)
  assert.equal(today.tokens, 420000)
  assert.equal(today.priced, 420000)
  assert.equal(today.nanoUsd, 1720000000)
  assert.equal(estimate(today), 'API 估算 $1.72')
  assert.equal(breakdown(today), '未命中输入 0.10M · 缓存命中 0.30M · 输出 0.02M')
  assert.equal(estimate(today.models[0]), estimate(today))
  const old = ledger.start({ ...request, model: 'other' }, 'p', midnight(now, -2))
  ledger.note(old, report)
  ledger.note(old, { total: 10000 })
  const { seven, month } = stats()
  assert.deepEqual(seven, month)
  assert.equal(seven.tokens, 640000)
  assert.equal(seven.priced, 420000)
  assert.equal(estimate(seven), 'API 估算 $1.72（仅计 0.42M）')
  assert.equal(estimate(seven.models.find((m) => m.model === 'other')!), '未估价')
  assert.equal(stats().today.tokens, today.tokens)
  // 同一通知包含多次调用的累计差值，单次输入未知。
  codex.update('one', { total: data(4), last: data(1) })
  assert.equal(stats().today.tokens, 840000)
  assert.equal(stats().today.priced, 840000)
  assert.equal(estimate(stats().today), 'API 估算 $3.44–$4.76')
})

test('仅 DSH 能识别已知 DeepSeek 名称的完整渠道后缀，其他标识不套价', (t) => {
  const flash = 'deepseek-v4.1-flash'
  const tagged = flash + '_' + 'ab12'.repeat(8)
  assert.deepEqual(estimateCost(tagged, report, now, 'dsh'), { nanoUsd: 27900000, extraNanoUsd: 0 })
  assert.equal(estimateCost(tagged, report, now, 'pi'), undefined)
  assert.equal(estimateCost(tagged + 'x', report, now, 'dsh'), undefined)
  assert.equal(estimateCost(tagged.slice(0, -1), report, now, 'dsh'), undefined)
  assert.equal(estimateCost(tagged.replace(flash, model), report, now, 'dsh'), undefined)
  const ledger = new Ledger(':memory:')
  t.after(() => ledger.close())
  const id = ledger.start({ ...request, agent: 'dsh', model: tagged }, 'p', now + 86400000)
  ledger.note(id, report)
  const day = ledger.summary('a', now + 86400000, defaultLimit(), '').today
  assert.equal(day.models[0].model, tagged)
  assert.equal(day.nanoUsd, 13950000)
  assert.equal(day.priced, report.total)
})

test('0.15.3 仅补算此前整轮未计价且明细齐全的数据，重开后区间和已计费用不变', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-price-upgrade-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'usage.sqlite')
  const old = new DatabaseSync(path)
  old.exec(`CREATE TABLE turns(
    id INTEGER PRIMARY KEY AUTOINCREMENT,ts INTEGER,device TEXT,agent TEXT,owner TEXT,model TEXT,
    effort TEXT,status TEXT,steps INTEGER DEFAULT 0,total INTEGER,input INTEGER,output INTEGER,
    cached INTEGER,reasoning INTEGER,uncached INTEGER,priced INTEGER,nanoUsd INTEGER
  )`)
  const insert =
    old.prepare(`INSERT INTO turns(ts,device,agent,owner,model,effort,status,total,input,output,cached,uncached,priced,nanoUsd)
    VALUES(?,'a',?,'p',?,'high','complete',420000,400000,20000,300000,?,?,?)`)
  insert.run(now, 'codex', model, 100000, 0, 0)
  insert.run(now, 'dsh', 'deepseek-v4.1-flash_' + '1234abcd'.repeat(4), 100000, 0, 0)
  insert.run(now, 'codex', model, 100000, 210000, 860000000)
  insert.run(now, 'codex', model, 100000, 420000, 3040000000)
  insert.run(now, 'codex', model, 50000, 0, 0)
  insert.run(now, 'pi', 'other', 100000, 0, 0)
  old.close()
  for (let i = 0; i < 2; i++) {
    const ledger = new Ledger(path)
    try {
      const { today, seven, month } = ledger.summary('a', now, defaultLimit(), '')
      assert.deepEqual(today, seven)
      assert.deepEqual(today, month)
      assert.equal(today.tokens, 2520000)
      assert.equal(today.priced, 1470000)
      assert.equal(today.nanoUsd, 5675800000)
      assert.equal(today.extraNanoUsd, 1320000000)
      assert.equal(estimate(today), 'API 估算 $5.68–$7.00（仅计 1.47M）')
      assert.equal(estimate(today.models.find((m) => m.agent === 'pi')!), '未估价')
    } finally {
      ledger.close()
    }
  }
})

test('Codex 累计差值没有末次用量时不猜长上下文，末次可核对时补齐明细', (t) => {
  const ledger = new Ledger(':memory:')
  t.after(() => ledger.close())
  const stats = () => ledger.summary('a', now, defaultLimit(), '').today
  const id = ledger.start(request, 'p', now)
  const codex = new CodexUsage()
  codex.bind('one', (c) => ledger.note(id, c))
  const call = {
    totalTokens: 420000,
    inputTokens: 400000,
    cachedInputTokens: 300000,
    outputTokens: 20000
  }
  codex.update('one', { total: call })
  assert.equal(stats().tokens, 420000)
  assert.equal(stats().priced, 420000)
  assert.equal(estimate(stats()), 'API 估算 $1.72–$3.04')
  codex.update('one', { total: { totalTokens: 840000 }, last: call })
  assert.equal(stats().tokens, 840000)
  assert.equal(stats().cached, 600000)
  assert.equal(stats().priced, 840000)
  assert.equal(estimate(stats()), 'API 估算 $4.76–$6.08')
})

test('展示时才按十亿分之一美元累计值四舍五入，半分不受浮点误差影响', (t) => {
  const ledger = new Ledger(':memory:')
  t.after(() => ledger.close())
  const day = ledger.summary('a', now, defaultLimit(), '').today
  const format = (nanoUsd: number) =>
    estimate({ ...day, reported: 1, turns: 1, priced: 1, tokens: 1, nanoUsd })
  assert.equal(format(1004999999), 'API 估算 $1.00')
  assert.equal(format(1005000000), 'API 估算 $1.01')
  assert.equal(format(150000), 'API 估算 < $0.01')
  assert.equal(format(8941000), 'API 估算 $0.01')
  assert.equal(format(5000000), 'API 估算 $0.01')
  assert.equal(format(0), 'API 估算 $0.00')
  assert.equal(millions(0), '0.00M')
  assert.equal(millions(4999), '< 0.01M')
  assert.equal(millions(5000), '0.01M')
  assert.equal(millions(1005000), '1.01M')
  assert.equal(millions(12346000), '12.35M')
  assert.equal(percent(1.5), '1.50%')
})

test('输入加输出超过总数时保留总量，不展示错误的零输出', (t) => {
  const ledger = new Ledger(':memory:')
  t.after(() => ledger.close())
  const id = ledger.start(request, 'p', now)
  ledger.note(id, { total: 100, input: 100, output: 50, cached: 10 })
  const { today } = ledger.summary('a', now, defaultLimit(), '')
  assert.equal(today.tokens, 100)
  assert.equal(today.priced, 0)
  assert.equal(breakdown(today), '未返回 Token 明细')
})

test('微量消耗显示小于两位小数的最小单位，底账保留到单个 Token', (t) => {
  const ledger = new Ledger(':memory:')
  t.after(() => ledger.close())
  const stats = () => ledger.summary('a', now, defaultLimit(), '').today
  const id = ledger.start(request, 'p', now)
  assert.equal(tokens(stats()), 'Token 未知')
  assert.equal(estimate(stats()), '')
  ledger.note(id, { input: 1, cached: 0, output: 0, total: 1 })
  assert.equal(tokens(stats()), '< 0.01M Token')
  assert.equal(estimate(stats()), 'API 估算 < $0.01')
  ledger.note(id, { input: 5, output: 3, total: 8 })
  ledger.note(id, { input: 7, cached: 9, output: 1, total: 8 })
  ledger.note(id, { total: 4 })
  assert.equal(stats().priced, 1)
  assert.equal(stats().nanoUsd, 8000)
  assert.equal(stats().tokens, 21)
  assert.equal(stats().reported, 1)
  assert.equal(stats().output, 4)
  assert.match(breakdown(stats()), /缓存未知的输入 < 0\.01M/)
  assert.match(breakdown(stats()), /未拆分 < 0\.01M/)
})

test('模型列表只展示前 30 项，设备总价和三项用量仍覆盖全部模型及档位', (t) => {
  const ledger = new Ledger(':memory:')
  t.after(() => ledger.close())
  for (let n = 0; n < 31; n++) {
    const id = ledger.start({ ...request, effort: 'level-' + n }, 'p', now)
    ledger.note(id, report)
    ledger.finish(id, 'complete')
  }
  const { today } = ledger.summary('a', now, defaultLimit(), '')
  assert.equal(today.models.length, 30)
  assert.equal(today.nanoUsd, 31 * 860000000)
  assert.equal(today.uncached + today.cached + today.output, today.tokens)
  assert.equal(today.tokens, 31 * report.total)
  assert.equal(estimate(today), 'API 估算 $26.66')
})

test('旧库升级保留用量，缓存不明不猜价，合并长请求用区间，重开不重复回填', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-usage-upgrade-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'usage.sqlite')
  const old = new DatabaseSync(path)
  old.exec(`CREATE TABLE turns(
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, device TEXT NOT NULL,
    agent TEXT NOT NULL, owner TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
    status TEXT NOT NULL, steps INTEGER NOT NULL DEFAULT 0,
    total INTEGER, input INTEGER, output INTEGER, cached INTEGER, reasoning INTEGER
  )`)
  const insert =
    old.prepare(`INSERT INTO turns(ts,device,agent,owner,model,effort,status,total,input,output,cached)
    VALUES(?,'a','codex','p',?,'high','complete',?,?,?,?)`)
  insert.run(now, model, 210000, 200000, 10000, 150000)
  insert.run(now, model, 210000, 200000, 10000, 0)
  insert.run(now, model, 420000, 400000, 20000, 300000)
  insert.run(now, model, 9, 0, 0, 0)
  old.close()
  for (let i = 0; i < 2; i++) {
    const ledger = new Ledger(path)
    try {
      const { today } = ledger.summary('a', now, defaultLimit(), '')
      assert.equal(today.tokens, 840009)
      assert.equal(today.priced, 630000)
      assert.equal(today.nanoUsd, 2580000000)
      assert.equal(today.extraNanoUsd, 1320000000)
      assert.equal(estimate(today), 'API 估算 $2.58–$3.90（仅计 0.63M）')
      assert.equal(today.uncached, 150000)
      assert.equal(today.cached, 450000)
      assert.equal(today.output, 40000)
      assert.match(breakdown(today), /缓存未知的输入 0\.20M/)
    } finally {
      ledger.close()
    }
  }
})
