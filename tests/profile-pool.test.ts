import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AgentError, type Profile } from '../src/agents/types.ts'
import { Controller, type Services } from '../src/core/controller.ts'
import { hostCatalog, type Runtime } from '../src/core/center.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { ProfilePool } from '../src/core/profile-pool.ts'
import type { ProfileAgent } from '../src/protocol.ts'

const signal = new AbortController().signal
test('从旧版迁移保留 Codex 选择，按智能体保存，仅明确选择后才探测，重启后保持', async (t) => {
  const codexPool = { enabled: true, ids: ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64)] }
  let saved: Partial<Parameters<Services['save']>[0]> = { codexPool }
  const probes: string[] = []
  const reads: string[] = []
  let failSave = false
  let failRead = false
  const reader = (agent: ProfileAgent) => (): Profile[] => {
    reads.push(agent)
    if (failRead) throw Error('私密路径')
    return ['private-a', 'private-b'].map((id) => ({
      id,
      label: id,
      adapter: {
        id: agent,
        name: agent,
        async models() {
          probes.push(agent + id)
          return cleanCatalog({ data: [{ model: 'model' }] })
        },
        async run() {
          throw Error()
        }
      }
    }))
  }
  const boot = async () => {
    const cfg: Runtime = { binary: 'unused' }
    const c = new Controller(cfg, {
      profiles: { pi: reader('pi'), cursor: reader('cursor') },
      readAccounts: async () => [],
      secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
      getPrefs: async () => saved,
      save: async (p) => {
        if (failSave) throw Error('保存失败')
        saved = structuredClone(p)
      },
      projects: async () => [],
      focus: async () => null,
      notify: () => {}
    })
    await c.init('fixture')
    t.after(() => c.shutdown())
    return { c, cfg }
  }
  const { c, cfg } = await boot()
  assert.deepEqual(reads, [])
  assert.deepEqual(c.snapshot().host.codexPool.ids, codexPool.ids)
  const load = async (agent: ProfileAgent) =>
    (await c.act({ type: 'loadProfiles', agent })).host.profilePools[agent]
  const pi = await load('pi')
  const cursor = await load('cursor')
  assert.ok(!pi.enabled && !cursor.enabled)
  const id = pi.accounts![0].id
  const other = cursor.accounts![0].id
  assert.notEqual(id, other)
  const choose = async (agent: ProfileAgent, ids: string[]) =>
    c.act({ type: 'setProfilePool', agent, enabled: !!ids.length, ids })
  assert.match((await choose('cursor', [id])).error, /已变化/)
  assert.match((await choose('cursor', ['../a'])).error, /请选择/)
  assert.match((await choose('cursor', [other, other])).error, /请选择/)
  assert.match((await choose('codex' as ProfileAgent, [id])).error, /未知/)
  failSave = true
  assert.match((await choose('pi', [id])).error, /保存失败/)
  assert.equal(cfg.profilePools?.pi?.enabled, false)
  failSave = false
  await Promise.all([
    choose('pi', [id]),
    choose('cursor', [other]),
    c.act({ type: 'setAutoUpdate', enabled: false })
  ])
  assert.deepEqual(probes, [])
  assert.deepEqual(saved.profilePools, {
    pi: { enabled: true, ids: [id] },
    cursor: { enabled: true, ids: [other] }
  })
  assert.deepEqual(saved.codexPool, codexPool)
  assert.equal(saved.autoUpdate, false)
  assert.doesNotMatch(JSON.stringify(saved), /private|adapter|\.cmd/)
  const second = await boot()
  assert.deepEqual(second.c.snapshot().host.profilePools.pi.ids, [id])
  await hostCatalog(second.cfg, 'cursor', signal)
  await hostCatalog(second.cfg, 'pi', signal)
  assert.deepEqual(probes, ['cursorprivate-a', 'piprivate-a'])
  failRead = true
  const state = await second.c.act({ type: 'loadProfiles', agent: 'pi' })
  assert.ok(state.host.profilePools.pi.error)
  const page = (await second.c.act({ type: 'diagnostics', query: { agent: 'pi' } })).diagnostics!
  assert.equal(page.rows[0].code, 'PROFILE_READ_FAILED')
  assert.equal(page.rows[0].stage, 'settings')
  assert.doesNotMatch(JSON.stringify(state), /私密路径/)
  await assert.rejects(second.cfg.profilePools!.pi!.acquire('model', signal), /无法读取/)
  await second.c.act({ type: 'setProfilePool', agent: 'pi', enabled: false, ids: [] })
  assert.deepEqual(saved.profilePools?.pi, { enabled: false, ids: [] })
  assert.deepEqual(saved.codexPool, codexPool)
  assert.deepEqual(saved.profilePools?.cursor, { enabled: true, ids: [other] })
})

test('目录缓存和执行绑定同一个适配器，已变更的命令、新增配置与失效名单均不继承选择', async () => {
  let serial = 0
  let profiles = ['a', 'b']
  const probes: string[] = []
  const pool = new ProfilePool(
    'cursor',
    () =>
      profiles.map((id) => {
        const n = ++serial
        let ready = false
        return {
          id,
          label: id,
          adapter: {
            id: 'cursor',
            name: 'Cursor',
            async models() {
              probes.push(id)
              ready = true
              return cleanCatalog({ data: [{ model: 'shared' }] })
            },
            async run() {
              assert.ok(ready)
              return String(n)
            }
          }
        }
      }),
    () => {},
    signal
  )
  await pool.refresh()
  const ids = [pool.snapshot().accounts![1].id]
  pool.configure(await pool.validate(true, ids))
  await pool.catalog(signal)
  const lease = await pool.acquire('shared', signal)
  const input = { model: 'shared', prompt: '', cwd: '', signal }
  const initial = await lease.adapter.run(input)
  assert.deepEqual(probes, ['b'])
  profiles = ['a', 'updated', 'c']
  await assert.rejects(pool.acquire('shared', signal), /没有可用/)
  assert.deepEqual(probes, ['b'])
  assert.equal(await lease.adapter.run(input), initial)
  lease.release()
  pool.configure({ enabled: true, ids: ['bad'] })
  assert.ok(pool.enabled)
  await assert.rejects(pool.catalog(signal), /没有可用/)
  assert.deepEqual(probes, ['b'])
})

test('所选命令不可用时目录和会话保留对应错误码，不回显配置内容', async () => {
  const profiles: Profile[] = [
    {
      id: 'demo',
      label: 'demo',
      adapter: {
        id: 'cursor',
        name: 'Cursor',
        async models() {
          throw new AgentError('local-detail', 'CURSOR_COMMAND')
        },
        async run() {
          throw Error()
        }
      }
    }
  ]
  const pool = new ProfilePool(
    'cursor',
    () => profiles,
    () => {},
    signal
  )
  await pool.refresh()
  pool.configure({ enabled: true, ids: [pool.snapshot().accounts![0].id] })
  for (const action of [() => pool.catalog(signal), () => pool.acquire('shared', signal)]) {
    await assert.rejects(action(), { code: 'CURSOR_COMMAND', message: /^((?!local-detail).)*$/ })
  }
  profiles[0].adapter.id = 'pi'
  await assert.rejects(pool.catalog(signal), { code: 'PROFILE_CHANGED' })
})

test('大目录先去重，个别配置失败可恢复，变更名单取消旧探测', async () => {
  let broken = true
  let wait = false
  let start!: () => void
  const started = new Promise<void>((r) => {
    start = r
  })
  const common = Array.from({ length: 1100 }, (_, i) => ({ model: 'm' + i }))
  const pool = new ProfilePool(
    'pi',
    () =>
      ['one', 'two', 'three'].map((id) => ({
        id,
        label: id,
        adapter: {
          id: 'pi',
          name: 'Pi',
          async models(signal) {
            if (id === 'three' && broken) throw Error('私密错误')
            if (id === 'two' && wait) {
              start()
              await new Promise((_, reject) =>
                signal!.addEventListener('abort', () => reject(Error()), { once: true })
              )
            }
            return cleanCatalog({ data: [...common, { model: id }] })
          },
          async run() {
            throw Error()
          }
        }
      })),
    () => {},
    signal
  )
  await pool.refresh()
  const ids = pool.snapshot().accounts!.map((a) => a.id)
  pool.configure(await pool.validate(true, ids))
  assert.equal((await pool.catalog(signal)).data.length, 1102)
  assert.ok(pool.snapshot().accounts![2].unavailable)
  broken = false
  const catalog = await pool.catalog(signal)
  assert.equal(catalog.data.length, 1103)
  assert.ok(catalog.data.some((m) => m.model === 'three'))
  assert.equal(pool.snapshot().accounts![2].unavailable, undefined)
  wait = true
  await pool.refresh()
  const listing = pool.catalog(signal)
  await started
  pool.configure({ enabled: true, ids: ids.slice(0, 1) })
  await assert.rejects(listing, /已变化/)
  assert.ok(pool.snapshot().accounts!.every((row) => !row.busy && !row.unavailable))
})
