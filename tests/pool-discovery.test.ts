import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { Profile, TextAgent } from '../src/agents/types.ts'
import { hostCatalog, type Runtime } from '../src/core/center.ts'
import { CodexSession } from '../src/core/codex.ts'
import { Controller, type Services } from '../src/core/controller.ts'
import { cleanCatalog } from '../src/core/models.ts'
import type { ProfileAgent, State } from '../src/protocol.ts'

const agents = ['codex', 'cursor', 'pi'] as const
type Agent = (typeof agents)[number]
function registry(state: State, agent: Agent) {
  return agent === 'codex' ? state.host.codexPool : state.host.profilePools[agent]
}

async function fixture(t: TestContext, options: { wait?: Promise<void>; fail?: Agent } = {}) {
  const reads: Agent[] = []
  const probes: Agent[] = []
  const writes: string[] = []
  const runs: string[] = []
  function read(agent: Agent) {
    reads.push(agent)
    if (options.fail === agent) throw Error('模拟读取失败，private-path')
  }
  function models(agent: Agent) {
    probes.push(agent)
    return cleanCatalog({ data: [{ model: 'fixture-model' }] })
  }
  // 目录预热也只走内存桩，不启动真实 Codex、Cursor 或 Pi。
  t.mock.method(CodexSession.prototype, 'models', async () => models('codex'))
  function adapter(agent: ProfileAgent): TextAgent {
    return {
      id: agent,
      name: agent,
      models: async () => models(agent),
      async run() {
        runs.push(agent)
        throw Error('发现阶段禁止调用模型')
      }
    }
  }
  const reader = (agent: ProfileAgent) => (): Profile[] => {
    read(agent)
    return [{ id: 'private-id-' + agent, label: agent + '-fixture', adapter: adapter(agent) }]
  }
  const services: Services = {
    readAccounts: async () => {
      read('codex')
      await options.wait
      return [
        {
          id: 'private-id-codex',
          email: 'private-email@example.test',
          home: 'private-home',
          session: 76,
          weekly: 34,
          updatedAt: Date.now()
        }
      ]
    },
    profiles: { cursor: reader('cursor'), pi: reader('pi') },
    secrets: {
      get: async () => null,
      set: async () => {
        writes.push('secret')
      },
      delete: async () => {
        writes.push('delete')
      }
    },
    getPrefs: async () => ({ autoUpdate: false }),
    save: async () => {
      writes.push('preferences')
    },
    projects: async () => [],
    focus: async () => null,
    notify: () => {}
  }
  const cfg: Runtime = {
    binary: 'unused',
    adapters: { cursor: adapter('cursor'), pi: adapter('pi') }
  }
  const controller = new Controller(cfg, services)
  t.after(async () => {
    await controller.shutdown()
    assert.deepEqual(runs, [])
  })
  await controller.init('fixture')
  return { controller, cfg, reads, probes, writes }
}

test('发现时并行读取三项注册表，不启用分配、不保存、不查询模型或返回私密字段', async (t) => {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  const { controller, reads, probes, writes } = await fixture(t, { wait })
  assert.deepEqual(reads, [])
  const request = controller.discoverPools()
  try {
    await setImmediate()
    // Codex 的读取还在等待，另两个注册表已经读过。
    assert.deepEqual([...reads].sort(), agents)
  } finally {
    release()
  }
  const state = await request
  assert.equal(state.error, '')
  assert.equal(state.host.autoUpdate, false)
  assert.equal(state.host.catalog, undefined)
  for (const agent of agents) {
    const pool = registry(state, agent)
    assert.equal(pool.enabled, false)
    assert.deepEqual(pool.ids, [])
    assert.equal(pool.accounts?.length, 1)
    assert.equal(pool.accounts[0].busy, 0)
    if (agent !== 'codex') assert.equal(pool.accounts[0].label, agent + '-fixture')
  }
  assert.equal(state.host.codexPool.accounts?.[0].session, 76)
  assert.equal(state.host.codexPool.accounts?.[0].weekly, 34)
  assert.doesNotMatch(JSON.stringify(state), /private-|adapter|fixture-model/)
  assert.deepEqual(writes, [])
  assert.deepEqual(probes, [])
})

test('同时发现共用进行中的读取，后续发现重读注册表，停止后不再读取', async (t) => {
  const options: { fail?: Agent } = {}
  const { controller, reads, probes, writes } = await fixture(t, options)
  const [first, second] = await Promise.all([controller.discoverPools(), controller.discoverPools()])
  assert.deepEqual(first.host, second.host)
  assert.deepEqual([...reads].sort(), agents)
  options.fail = 'cursor'
  const changed = await controller.discoverPools()
  assert.ok(changed.host.profilePools.cursor.error)
  assert.equal(changed.host.profilePools.cursor.accounts, undefined)
  assert.equal(first.host.profilePools.cursor.accounts?.length, 1)
  assert.deepEqual([...reads].sort(), [...agents, ...agents].sort())
  const before = reads.length
  await controller.shutdown()
  await controller.discoverPools()
  assert.equal(reads.length, before)
  assert.deepEqual(probes, [])
  assert.deepEqual(writes, [])
})

for (const failed of agents) {
  test(failed + ' 账号发现失败只影响自身，重试后可恢复', async (t) => {
    const options: { fail?: Agent } = { fail: failed }
    const { controller, writes, probes } = await fixture(t, options)
    const state = await controller.discoverPools()
    assert.equal(state.error, '')
    assert.doesNotMatch(JSON.stringify(state), /private-/)
    for (const agent of agents) {
      const pool = registry(state, agent)
      if (agent === failed) assert.ok(pool.error)
      else {
        assert.equal(pool.error, undefined)
        assert.equal(pool.accounts?.length, 1)
      }
    }
    delete options.fail
    const retry = registry(await controller.discoverPools(), failed)
    assert.equal(retry.error, undefined)
    assert.equal(retry.accounts?.length, 1)
    assert.deepEqual(probes, [])
    assert.deepEqual(writes, [])
  })
}

test('已启用分配时重复发现保留选择、占用和模型缓存', async (t) => {
  const { controller, cfg, writes, probes } = await fixture(t)
  const initial = await controller.discoverPools()
  const signal = new AbortController().signal
  for (const agent of agents) {
    const ids = [registry(initial, agent).accounts![0].id]
    const state = await controller.act(
      agent === 'codex'
        ? { type: 'setCodexPool', enabled: true, ids }
        : { type: 'setProfilePool', agent, enabled: true, ids }
    )
    assert.equal(state.error, '')
    await hostCatalog(cfg, agent, signal)
  }
  assert.deepEqual(probes, agents)
  const saved = [...writes]
  const lease = await cfg.profilePools!.pi!.acquire('fixture-model', signal)
  try {
    for (let n = 0; n < 2; n++) {
      const state = await controller.discoverPools()
      for (const agent of agents) {
        const pool = registry(state, agent)
        assert.equal(pool.enabled, true)
        assert.deepEqual(pool.ids, [registry(initial, agent).accounts![0].id])
        assert.equal(pool.accounts?.[0].busy, agent === 'pi' ? 1 : 0)
      }
      assert.deepEqual(writes, saved)
      assert.deepEqual(probes, agents)
    }
    // 再显式读取目录，确认发现操作未清空缓存。
    for (const agent of agents) {
      const catalog = await hostCatalog(cfg, agent, signal)
      assert.equal(catalog.model, 'fixture-model')
    }
    assert.deepEqual(probes, agents)
  } finally {
    lease.release()
  }
})
