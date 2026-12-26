// T0016　诊断日志存储的隔离与边界测试。全部使用合成数据与临时目录，不联网。
// 合成时间戳统一基于 base，存储一律注入 now，避免真实保留期清理干扰断言。
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import type { Diagnostic } from '../src/protocol.ts'

const base = 1_000_000_000_000
const marker = 'SECRET-'
// 测试消毒函数：只放行协议必需字段齐全的行，任何带敏感标记的内容一律拒绝。
function sanitize(raw: unknown): Diagnostic | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  if (typeof r.at !== 'number' || !Number.isFinite(r.at)) return undefined
  if (typeof r.ref !== 'string' || !r.ref) return undefined
  if (r.side !== 'center' && r.side !== 'work') return undefined
  if (r.level !== 'error' && r.level !== 'warning') return undefined
  if (typeof r.code !== 'string' || !r.code) return undefined
  if (typeof r.stage !== 'string' || typeof r.version !== 'string') return undefined
  if (JSON.stringify(raw).includes(marker)) return undefined
  const row: Diagnostic = {
    at: r.at,
    ref: r.ref,
    side: r.side,
    level: r.level,
    code: r.code,
    stage: r.stage,
    version: r.version
  }
  if (typeof r.exit === 'number') row.exit = r.exit
  if (typeof r.device === 'string') row.device = r.device
  return row
}

function rows() {
  let n = 0
  return (overrides: Partial<Diagnostic> = {}): Diagnostic => {
    n++
    return {
      at: base + n * 1000,
      ref: 'ref-' + n,
      side: 'center',
      level: 'error',
      code: 'TEST_CODE',
      stage: 'test',
      version: '0.15.2-test',
      ...overrides
    }
  }
}

function place(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-diag-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // 父目录由存储自行创建，且不能是盘根。
  return join(dir, 'logs', 'diagnostics.jsonl')
}

const lines = (text: string) => text.split('\n').filter((line) => line.trim()).length

test('仅内存模式：读取倒序、limit 淘汰并计入 dropped', async () => {
  const make = rows()
  const store = new DiagnosticStore(undefined, sanitize, { now: () => base })
  assert.equal(store.volatile, true)
  assert.equal(store.dropped, 0)
  for (const at of [1000, 2000, 3000]) store.record(make({ at: base + at }))
  assert.deepEqual(
    (await store.read()).map((row) => row.at),
    [base + 3000, base + 2000, base + 1000]
  )
  assert.equal(store.dropped, 0)
  await store.close()

  const small = new DiagnosticStore(undefined, sanitize, { limit: 2, now: () => base })
  for (const at of [1000, 2000, 3000]) small.record(make({ at: base + at }))
  assert.equal(small.dropped, 1)
  assert.deepEqual(
    (await small.read()).map((row) => row.at),
    [base + 3000, base + 2000]
  )
  await small.close()
})

test('文件模式：未写入前不建文件，落盘后可重开，消毒函数逐行生效', async (t) => {
  const make = rows()
  const file = place(t)
  const store = new DiagnosticStore(file, sanitize, { now: () => base })
  assert.equal(store.volatile, false)
  await store.flush()
  assert.equal(statSync(file, { throwIfNoEntry: false }), undefined)
  for (const at of [1000, 2000, 3000]) store.record(make({ at: base + at }))
  await store.flush()
  await store.close()
  assert.equal(lines(readFileSync(file, 'utf8')), 3)

  let calls = 0
  const spy = (raw: unknown) => {
    calls++
    assert.equal(typeof raw, 'object')
    return sanitize(raw)
  }
  const again = new DiagnosticStore(file, spy, { now: () => base })
  assert.equal(again.volatile, false)
  assert.deepEqual(
    (await again.read()).map((row) => row.at),
    [base + 3000, base + 2000, base + 1000]
  )
  assert.equal(calls, 3)
  await again.close()
})

test('不保存派生 message，磁盘与读取结果都不含该字段', async (t) => {
  const make = rows()
  const file = place(t)
  const store = new DiagnosticStore(file, sanitize, { now: () => base })
  store.record({ ...make(), message: 'derived text' } as Diagnostic)
  const seen = await store.read()
  assert.equal(
    seen.some((row) => 'message' in row),
    false
  )
  await store.flush()
  await store.close()
  const text = readFileSync(file, 'utf8')
  assert.equal(text.includes('derived'), false)
  assert.equal(text.includes('"message"'), false)
  const again = new DiagnosticStore(file, sanitize, { now: () => base })
  assert.equal(
    (await again.read()).some((row) => 'message' in row),
    false
  )
  await again.close()
})

test('并发：连发记录与交错的 read/flush 不串行错乱', async (t) => {
  const make = rows()
  const file = place(t)
  const store = new DiagnosticStore(file, sanitize, { now: () => base })
  const mixed: Promise<unknown>[] = []
  for (let i = 1; i <= 200; i++) {
    store.record(make({ at: base + i * 1000 }))
    if (i % 50 === 0) mixed.push(store.flush(), store.read())
  }
  mixed.push(store.flush())
  await Promise.all(mixed)
  const final = await store.read()
  assert.equal(final.length, 200)
  assert.deepEqual(
    final.map((row) => row.at),
    Array.from({ length: 200 }, (_, i) => base + (200 - i) * 1000)
  )
  assert.equal(store.dropped, 0)
  await store.close()
  assert.equal(lines(readFileSync(file, 'utf8')), 200)
  const again = new DiagnosticStore(file, sanitize, { now: () => base })
  assert.deepEqual(await again.read(), final)
  await again.close()
})

test('有界队列：超过 limit 时丢弃最旧的未落盘行并计入 dropped', async (t) => {
  const make = rows()
  const file = place(t)
  const store = new DiagnosticStore(file, sanitize, { limit: 4, now: () => base })
  for (let i = 1; i <= 20; i++) store.record(make({ at: base + i * 1000 }))
  assert.equal(store.dropped, 16)
  assert.deepEqual(
    (await store.read()).map((row) => row.at),
    [base + 20000, base + 19000, base + 18000, base + 17000]
  )
  await store.flush()
  await store.close()
  const again = new DiagnosticStore(file, sanitize, { now: () => base })
  const loaded = await again.read()
  assert.equal(loaded.length, 4)
  assert.equal(loaded[0]?.at, base + 20000)
  await again.close()
})

test('尺寸上限先到先清理：压缩后回到预算内，保留淘汰不计入 dropped', async (t) => {
  const make = rows()
  const file = place(t)
  const store = new DiagnosticStore(file, sanitize, { maxBytes: 800, now: () => base })
  for (let i = 1; i <= 10; i++) store.record(make({ at: base + i * 1000 }))
  const before = await store.read()
  assert.equal(before.length, 10)
  await store.flush()
  const kept = await store.read()
  assert.ok(kept.length > 0 && kept.length < before.length)
  assert.equal(kept[0]?.at, base + 10000)
  assert.ok(statSync(file).size <= 800)
  assert.equal(store.dropped, 0)
  await store.close()
  const again = new DiagnosticStore(file, sanitize, { now: () => base })
  assert.deepEqual(await again.read(), kept)
  await again.close()
})

test('保留期清理：超龄行从内存与磁盘同时消失', async (t) => {
  const make = rows()
  const file = place(t)
  let clock = base + 10_000
  const store = new DiagnosticStore(file, sanitize, { maxAge: 5_000, now: () => clock })
  for (const at of [6_000, 8_000, 10_000]) store.record(make({ at: base + at }))
  assert.deepEqual(
    (await store.read()).map((row) => row.at),
    [base + 10_000, base + 8_000, base + 6_000]
  )
  clock = base + 12_000
  store.record(make({ at: clock }))
  // 保留期 5 秒，截止点为 base+7000：只淘汰 base+6000，其余仍有效。
  assert.deepEqual(
    (await store.read()).map((row) => row.at),
    [clock, base + 10_000, base + 8_000]
  )
  await store.flush()
  await store.close()
  const again = new DiagnosticStore(file, sanitize, { maxAge: 5_000, now: () => clock })
  const loaded = await again.read()
  assert.deepEqual(
    loaded.map((row) => row.at),
    [clock, base + 10_000, base + 8_000]
  )
  assert.equal(
    loaded.some((row) => row.at < clock - 5_000),
    false
  )
  await again.close()
})

test('交错清理：压缩与追加、flush 交错时磁盘始终是合法行且收敛到预算内', async (t) => {
  const make = rows()
  const file = place(t)
  const store = new DiagnosticStore(file, sanitize, { maxBytes: 1200, now: () => base })
  const pending: Promise<unknown>[] = []
  for (let i = 0; i < 12; i++) {
    store.record(make({ at: base + i * 3000 }))
    store.record(make({ at: base + i * 3000 + 1 }))
    store.record(make({ at: base + i * 3000 + 2 }))
    if (i % 3 === 2) pending.push(store.flush())
    if (i % 4 === 3) pending.push(store.read())
    await new Promise((resolve) => setImmediate(resolve))
  }
  pending.push(store.flush())
  await Promise.all(pending)
  await store.close()
  for (const line of readFileSync(file, 'utf8').split('\n')) if (line.trim()) JSON.parse(line)
  assert.ok(statSync(file).size <= 1200)
  const final = await store.read()
  const again = new DiagnosticStore(file, sanitize, { now: () => base })
  assert.deepEqual(await again.read(), final)
  await again.close()
})

test('损坏与敏感标记：消毒过滤一切坏行，重写后磁盘不再含标记', async (t) => {
  const make = rows()
  const file = place(t)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    [
      JSON.stringify(make({ at: base + 1000 })),
      'not-json{{{{',
      JSON.stringify({ at: base + 3000, marker: marker + 'token' }),
      JSON.stringify(make({ at: base + 2000 })),
      '',
      JSON.stringify({ ...make({ at: base + 4000 }), code: marker + 'code' }),
      '   '
    ].join('\n')
  )
  const store = new DiagnosticStore(file, sanitize, { now: () => base })
  assert.equal(store.volatile, false)
  const seen = await store.read()
  assert.deepEqual(
    seen.map((row) => row.at),
    [base + 2000, base + 1000]
  )
  assert.equal(JSON.stringify(seen).includes(marker), false)
  await store.flush()
  await store.close()
  const text = readFileSync(file, 'utf8')
  assert.equal(text.includes(marker), false)
  assert.equal(text.includes('not-json'), false)
  assert.equal(lines(text), 2)
  const again = new DiagnosticStore(file, sanitize, { now: () => base })
  assert.deepEqual(await again.read(), seen)
  await again.close()
})

test('超预算旧文件：只加载尾部最新内容，压缩后回到预算内', async (t) => {
  const make = rows()
  const file = place(t)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    Array.from({ length: 30 }, (_, i) => JSON.stringify(make({ at: base + (i + 1) * 1000 }))).join(
      '\n'
    ) + '\n'
  )
  assert.ok(statSync(file).size > 2000)
  const store = new DiagnosticStore(file, sanitize, { maxBytes: 2000, now: () => base })
  const loaded = await store.read()
  assert.equal(loaded[0]?.at, base + 30_000)
  assert.ok(loaded.length >= 1 && loaded.length < 30)
  await store.flush()
  await store.close()
  assert.ok(statSync(file).size <= 2000)
  const again = new DiagnosticStore(file, sanitize, { maxBytes: 2000, now: () => base })
  assert.deepEqual(await again.read(), loaded)
  await again.close()
})

test('落盘失败：连续失败后降级为有界内存，不抛错且保住内存行', async (t) => {
  const make = rows()
  const file = place(t)
  const store = new DiagnosticStore(file, sanitize, { limit: 2, now: () => base })
  store.record(make({ at: base + 1000 }))
  await store.flush()
  assert.equal(store.volatile, false)
  // 运行中把文件换成了目录，模拟持续写盘失败。
  rmSync(file)
  mkdirSync(file)
  store.record(make({ at: base + 2000 }))
  store.record(make({ at: base + 3000 }))
  for (let i = 0; i < 5 && !store.volatile; i++) await store.flush()
  assert.equal(store.volatile, true)
  // 队列里的 2 行加降级淘汰的 1 行都计入 dropped，内存按 limit 收敛。
  assert.equal(store.dropped, 3)
  assert.deepEqual(
    (await store.read()).map((row) => row.at),
    [base + 3000, base + 2000]
  )
  store.record(make({ at: base + 4000 }))
  assert.equal(store.dropped, 4)
  assert.deepEqual(
    (await store.read()).map((row) => row.at),
    [base + 4000, base + 3000]
  )
  await store.flush()
  await store.close()
})

test('启动即失败：路径被目录占用时直接降级，不抛错', async (t) => {
  const make = rows()
  const file = place(t)
  mkdirSync(file, { recursive: true })
  const store = new DiagnosticStore(file, sanitize, { now: () => base })
  assert.equal(store.volatile, true)
  assert.deepEqual(await store.read(), [])
  store.record(make())
  assert.equal(store.volatile, true)
  await store.flush()
  assert.deepEqual(
    (await store.read()).map((row) => row.at),
    [base + 1000]
  )
  await store.close()
})

test('硬链接与松散权限：硬链接降级，权限收紧后继续用文件', async (t) => {
  const make = rows()
  const file = place(t)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(make({ at: base + 1000 })) + '\n')
  linkSync(file, file + '.link')
  const linked = new DiagnosticStore(file, sanitize, { now: () => base })
  assert.equal(linked.volatile, true)
  // 降级后不读取可疑文件的内容，从空内存开始。
  assert.deepEqual(await linked.read(), [])
  linked.record(make({ at: base + 2000 }))
  assert.deepEqual(
    (await linked.read()).map((row) => row.at),
    [base + 2000]
  )
  await linked.close()
  rmSync(file + '.link')

  if (process.platform === 'win32') return
  const shared = place(t)
  const first = new DiagnosticStore(shared, sanitize, { now: () => base })
  first.record(make())
  await first.flush()
  await first.close()
  chmodSync(shared, 0o644)
  const tightened = new DiagnosticStore(shared, sanitize, { now: () => base })
  assert.equal(tightened.volatile, false)
  assert.equal(lstatSync(shared).mode & 0o077, 0)
  await tightened.close()
})

test('目录符号链接：路径解析后不一致即降级', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-diag-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const real = join(dir, 'real')
  mkdirSync(real)
  const link = join(dir, 'link')
  try {
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    return t.skip('当前环境不允许创建目录符号链接')
  }
  const store = new DiagnosticStore(join(link, 'd.jsonl'), sanitize, { now: () => base })
  assert.equal(store.volatile, true)
  await store.close()
})

test('记录同样消毒：消毒函数拒绝的行直接丢弃，不落盘', async (t) => {
  const make = rows()
  const file = place(t)
  const store = new DiagnosticStore(file, sanitize, { now: () => base })
  store.record(make({ at: base + 1000 }))
  store.record({ ...make(), code: marker + 'leak' })
  store.record(make({ at: base + 2000 }))
  assert.equal(store.dropped, 1)
  assert.deepEqual(
    (await store.read()).map((row) => row.at),
    [base + 2000, base + 1000]
  )
  await store.flush()
  await store.close()
  const text = readFileSync(file, 'utf8')
  assert.equal(text.includes(marker), false)
  assert.equal(lines(text), 2)

  const memory = new DiagnosticStore(undefined, sanitize, { now: () => base })
  memory.record({ ...make(), code: marker + 'leak' })
  assert.equal(memory.dropped, 1)
  assert.deepEqual(await memory.read(), [])
  await memory.close()
})

test('关闭：关闭前冲刷、关闭后记录被忽略且幂等', async (t) => {
  const make = rows()
  const file = place(t)
  const store = new DiagnosticStore(file, sanitize, { now: () => base })
  store.record(make({ at: base + 1000 }))
  await store.close()
  const text = readFileSync(file, 'utf8')
  assert.equal(lines(text), 1)
  store.record(make({ at: base + 2000 }))
  assert.equal(store.dropped, 1)
  assert.equal(readFileSync(file, 'utf8'), text)
  await store.close()
  await store.flush()
  assert.deepEqual(
    (await store.read()).map((row) => row.at),
    [base + 1000]
  )
})

test('清空：内存立即清空，磁盘重写为空，dropped 归零', async (t) => {
  const make = rows()
  const file = place(t)
  const store = new DiagnosticStore(file, sanitize, { now: () => base })
  store.record(make({ at: base + 1000 }))
  store.record(make({ at: base + 2000 }))
  await store.flush()
  await store.clear()
  assert.deepEqual(await store.read(), [])
  assert.equal(store.dropped, 0)
  await store.close()
  assert.equal(readFileSync(file, 'utf8'), '')
  const again = new DiagnosticStore(file, sanitize, { now: () => base })
  assert.deepEqual(await again.read(), [])
  await again.close()
  const memory = new DiagnosticStore(undefined, sanitize, { now: () => base })
  memory.record(make())
  await memory.clear()
  assert.deepEqual(await memory.read(), [])
  await memory.close()
})

test('时间乱序：读取按 at 倒序，返回副本不受外部改动影响', async () => {
  const make = rows()
  const store = new DiagnosticStore(undefined, sanitize, { now: () => base })
  for (const at of [500, 300, 900, 100]) store.record(make({ at: base + at }))
  assert.deepEqual(
    (await store.read()).map((row) => row.at),
    [base + 900, base + 500, base + 300, base + 100]
  )
  const copy = await store.read()
  copy[0]!.code = 'MUTATED'
  assert.equal((await store.read())[0]?.code, 'TEST_CODE')
  await store.close()
})
