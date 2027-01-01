import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CodexPool, type AccountProbe } from '../src/core/codex-pool.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { Controller, type Services } from '../src/core/controller.ts'
import type { Runtime } from '../src/core/center.ts'
import type { AccountRow } from '../src/native/orca-accounts.ts'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { resolve, promise }
}
const signal = new AbortController().signal
const account = (id: string, weekly?: number, session?: number): AccountRow => ({
  id,
  email: id + '@example.invalid',
  ...(id === 'system' ? {} : { home: '/fixture/' + id }),
  weekly,
  session,
  updatedAt: Date.now()
})
const models: AccountProbe = async (row) =>
  cleanCatalog({ data: [{ model: 'shared' }, { model: row.id }] })
async function poolOf(rows: AccountRow[], probe = models) {
  const events = { reads: 0 }
  const pool = new CodexPool(
    async () => {
      events.reads++
      return rows
    },
    probe,
    () => {},
    signal
  )
  assert.equal(pool.enabled, false)
  assert.equal(events.reads, 0)
  await pool.refresh()
  const ids = pool.snapshot().accounts!.map((r) => r.id)
  pool.configure(await pool.validate(true, ids))
  return { pool, ids, events }
}

test('系统未登录时仅使用 Orca 当前托管账号，额度未知不妨碍默认登录', async () => {
  const current = { ...account('current'), active: true }
  const rows = [account('other', 95), current]
  const pool = new CodexPool(
    async () => rows,
    models,
    () => {},
    signal
  )
  assert.deepEqual(await pool.defaultLogin(signal), { account: current })
  assert.deepEqual(pool.preferences, { enabled: false, ids: [] })
  assert.doesNotMatch(JSON.stringify(pool.snapshot()), /active|fixture|current@/)
  rows.push(account('system'))
  assert.equal((await pool.defaultLogin(signal)).account, undefined)
  rows.pop()
  current.active = false
  assert.equal((await pool.defaultLogin(signal)).account, undefined)
  rows.length = 0
  assert.deepEqual(await pool.defaultLogin(signal), { account: undefined })
})

test('并发默认登录合并查询，不等待额度发现，也不替换已有的分配快照', async () => {
  const full = deferred()
  const login = { ...account('current'), active: true }
  let reads = 0
  const pool = new CodexPool(
    async (mode) => {
      if (mode === 'login') {
        reads++
        return [login]
      }
      await full.promise
      return [account('current', 70)]
    },
    models,
    () => {},
    signal
  )
  const discovering = pool.discover()
  const both = await Promise.all([pool.defaultLogin(signal), pool.defaultLogin(signal)])
  assert.ok(both.every((r) => r.account === login))
  assert.equal(reads, 1)
  full.resolve()
  await discovering
  login.active = false
  assert.equal((await pool.defaultLogin(signal)).account, undefined)
  assert.equal(reads, 2)
  assert.equal(pool.snapshot().accounts?.[0].weekly, 70)
})

test('默认登录读取失败时沿用系统，读取期间启用分配或取消则中止', async () => {
  const failed = new CodexPool(
    async () => {
      throw Error('private')
    },
    models,
    () => {},
    signal
  )
  const result = await failed.defaultLogin(signal)
  assert.equal(result.account, undefined)
  assert.equal(result.failure?.code, 'ACCOUNT_READ_FAILED')
  for (const cancel of [true, false]) {
    const gate = deferred()
    const ctrl = new AbortController()
    const pool = new CodexPool(
      async () => {
        await gate.promise
        return [{ ...account('current'), active: true }]
      },
      models,
      () => {},
      signal
    )
    const result = pool.defaultLogin(ctrl.signal)
    if (cancel) ctrl.abort()
    else pool.configure({ enabled: true, ids: [] })
    gate.resolve()
    await assert.rejects(result)
  }
})

test('按最紧的已知额度窗口排序，只有周额度的套餐仍可用，型号必须匹配', async () => {
  const rows = [account('system', 94, 12), account('weekly', 28), account('high', 0, 99)]
  const { pool } = await poolOf(rows)
  const cat = await pool.catalog(signal)
  assert.deepEqual(
    cat.data.map((r) => r.model),
    ['shared', 'weekly', 'system']
  )
  const l = await pool.acquire('', signal)
  assert.equal(l.home, rows[1].home)
  l.release()
  const specific = await pool.acquire('system', signal)
  assert.equal(specific.home, undefined)
  assert.equal(specific.email, rows[0].email)
  await assert.rejects(pool.acquire('high', signal), { code: 'MODEL_UNAVAILABLE' })
  specific.release()
  rows[0].session = 98
  const next = await pool.acquire('shared', signal)
  assert.equal(next.email, rows[0].email)
  next.release()
})
test('同时到达时按占用分配，关闭幂等，多个请求共用一次读取', async () => {
  const { pool, events } = await poolOf([account('one', 90), account('two', 86)])
  const before = events.reads
  const leases = await Promise.all(Array.from({ length: 4 }, () => pool.acquire('shared', signal)))
  assert.equal(events.reads, before + 1)
  assert.deepEqual(
    pool.snapshot().accounts!.map((r) => r.busy),
    [2, 2]
  )
  for (const lease of leases) {
    lease.release()
    lease.release()
  }
  assert.deepEqual(
    pool.snapshot().accounts!.map((r) => r.busy),
    [0, 0]
  )
})
test('额度耗尽只影响后续分配，不切走正在工作的账号，不捏造窗口', async () => {
  const { pool } = await poolOf([account('one', 96), account('two', 10)])
  const lease = await pool.acquire('', signal)
  lease.limited()
  assert.equal(pool.snapshot().accounts![0].limited, true)
  assert.equal(pool.snapshot().accounts![0].session, undefined)
  assert.equal(pool.snapshot().accounts![0].busy, 1)
  assert.equal(lease.email, 'one@example.invalid')
  lease.release()
  const next = await pool.acquire('', signal)
  assert.equal(next.email, 'two@example.invalid')
  next.release()
})
test('系统和托管目录登录同一账号时共用暂停状态，其他登录不受影响', async () => {
  const same = { ...account('system', 99), email: 'ONE@example.invalid' }
  const { pool } = await poolOf([account('one', 98), same, account('two', 10)])
  const lease = await pool.acquire('one', signal)
  lease.limited()
  lease.release()
  assert.deepEqual(
    pool.snapshot().accounts!.map((r) => !!r.limited),
    [true, true, false]
  )
  const next = await pool.acquire('shared', signal)
  assert.equal(next.email, 'two@example.invalid')
  next.release()
})
test('未知、过期、异常和耗尽的额度均不探测模型，不回退到名单外的系统账号', async () => {
  let calls = 0
  const rows = [
    account('none'),
    account('bad', 99, 101),
    account('used', 0),
    account('old', 80),
    account('future', 90),
    account('system', 100)
  ]
  rows[3].updatedAt -= 16 * 60_000
  rows[4].updatedAt += 300_000
  const { pool, ids } = await poolOf(rows, async (r, s) => {
    calls++
    return models(r, s)
  })
  pool.configure({ enabled: true, ids: ids.slice(0, -1) })
  await assert.rejects(pool.catalog(signal), { code: 'QUOTA_UNKNOWN' })
  await assert.rejects(pool.acquire('', signal), { code: 'QUOTA_UNKNOWN' })
  assert.equal(calls, 0)
  assert.equal(JSON.stringify(pool.preferences).includes('example.invalid'), false)
  assert.equal(JSON.stringify(pool.snapshot()).includes('/fixture/'), false)
})
test('区分空名单、零额度、额度未知、设备策略与模型不匹配', async () => {
  const rows = [account('one', 0)]
  const { pool } = await poolOf(rows)
  await assert.rejects(pool.catalog(signal), { code: 'POOL_EXHAUSTED' })
  rows[0] = account('one')
  await assert.rejects(pool.acquire('', signal), { code: 'QUOTA_UNKNOWN' })
  rows[0] = account('one', 75)
  await assert.rejects(
    pool.acquire('shared', signal, () => false),
    { code: 'POLICY_LIMIT' }
  )
  await assert.rejects(
    pool.acquire('absent', signal, () => false),
    { code: 'MODEL_UNAVAILABLE' }
  )
  rows.length = 0
  await assert.rejects(pool.acquire('', signal), { code: 'POOL_EMPTY' })
})
test('账号取消、同槽位改登、新增登录均不会继承旧授权；单账号模型探测失败不影响其他账号', async () => {
  const rows = [account('broken', 99), account('good', 55)]
  const { pool, ids } = await poolOf(rows, async (row, s) => {
    if (row.id === 'broken') throw Error('private@example.invalid')
    return models(row, s)
  })
  const lease = await pool.acquire('', signal)
  assert.equal(lease.email, rows[1].email)
  rows[1].email = 'someone-else@example.invalid'
  rows.push(account('another', 100))
  await assert.rejects(pool.acquire('', signal), /没有可用/)
  assert.notEqual(lease.email, rows[1].email)
  lease.release()
  await assert.rejects(pool.validate(true, ids), /登录已变化/)
  await assert.rejects(pool.validate(true, [ids[0], ids[0]]), /请选择/)
  await assert.rejects(pool.validate(true, ['../../home']), /请选择/)
  pool.configure({ enabled: true, ids: ['bad'] })
  assert.equal(pool.enabled, true)
  await assert.rejects(pool.acquire('', signal), /没有可用/)
})
test('异步探测期间取消请求或调整名单不会迟到占用', async () => {
  for (const cancel of [true, false]) {
    const started = deferred()
    const gate = deferred()
    const ctrl = new AbortController()
    const { pool } = await poolOf([account('aaa', 85)], async (r, s) => {
      started.resolve()
      await gate.promise
      return models(r, s)
    })
    const result = pool.acquire('', ctrl.signal)
    await started.promise
    if (cancel) ctrl.abort()
    else pool.configure({ enabled: false, ids: [] })
    gate.resolve()
    await assert.rejects(result)
    assert.equal(pool.snapshot().accounts![0].busy, 0)
  }
})
test('只有中心确认并保存成功后启用，重启保留，读取失败可恢复系统默认，绝不持久化原始账号', async (t) => {
  let failRead = false,
    failSave = false,
    reads = 0
  let saved: Partial<Parameters<Services['save']>[0]> = {}
  const services: Services = {
    readAccounts: async () => {
      reads++
      if (failRead) throw Error('私人信息 foo@example.invalid')
      return [account('system', 50), account('picked', 75)]
    },
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    getPrefs: async () => saved,
    save: async (value) => {
      if (failSave) throw Error('保存失败')
      saved = value
    },
    notify: () => {},
    projects: async () => [],
    focus: async () => null
  }
  const boot = async () => {
    const cfg: Runtime = { binary: 'unused' }
    const c = new Controller(cfg, services)
    await c.init('fixture')
    t.after(() => c.shutdown())
    return { c, cfg }
  }
  const { c, cfg } = await boot()
  assert.equal(reads, 0)
  const first = (await c.act({ type: 'loadCodexAccounts' })).host.codexPool
  assert.equal(first.accounts!.length, 2)
  assert.ok(!JSON.stringify(first).includes('picked@'))
  assert.equal(first.enabled, false)
  const ids = [first.accounts![1].id]
  failSave = true
  assert.match((await c.act({ type: 'setCodexPool', enabled: true, ids })).error, /保存失败/)
  assert.equal(cfg.codexPool?.enabled, false)
  failSave = false
  const accepted = await c.act({ type: 'setCodexPool', enabled: true, ids })
  assert.deepEqual(accepted.host.codexPool.ids, ids)
  assert.equal(cfg.codexPool?.enabled, true)
  await c.act({ type: 'setAutoUpdate', enabled: false })
  assert.deepEqual(saved.codexPool, { enabled: true, ids })
  assert.doesNotMatch(JSON.stringify(saved), /example.invalid|fixture|picked/)
  const other = await boot()
  assert.equal(other.cfg.codexPool?.enabled, true)
  assert.deepEqual(other.c.snapshot().host.codexPool.ids, ids)
  failRead = true
  const failed = await other.c.act({ type: 'loadCodexAccounts' })
  assert.doesNotMatch(JSON.stringify(failed), /私人信息|foo@/)
  assert.ok(failed.host.codexPool.error)
  const page = (await other.c.act({ type: 'diagnostics', query: { agent: 'codex' } })).diagnostics!
  assert.equal(page.rows[0].code, 'ACCOUNT_READ_FAILED')
  assert.equal(page.rows[0].stage, 'settings')
  await assert.rejects(other.cfg.codexPool!.acquire('', signal), /无法读取/)
  const off = await other.c.act({ type: 'setCodexPool', enabled: false, ids: [] })
  assert.equal(off.host.codexPool.enabled, false)
  assert.deepEqual(saved.codexPool, { enabled: false, ids: [] })
})
