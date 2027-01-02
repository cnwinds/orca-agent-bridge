import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Profile, TextAgent } from '../src/agents/types.ts'
import { serveConnection, type Runtime } from '../src/core/center.ts'
import { cleanCatalog, type ModelCatalog } from '../src/core/models.ts'
import { ProfilePool } from '../src/core/profile-pool.ts'
import type { Link } from '../src/core/transport.ts'
import { Usage } from '../src/core/usage.ts'
import { defaultUsage, type Device } from '../src/protocol.ts'
import type { ProfileAgent, Grant } from '../src/protocol.ts'

type Frame = {
  kind: string
  sid?: string
  error?: string
  catalog?: ModelCatalog
  event?: { type: string; model?: string; text?: string }
}

async function fixture(t: TestContext, agent: ProfileAgent) {
  const lifetime = new AbortController()
  const links: Link[] = []
  const calls: { index: number; prompt: string; model: string; signal: AbortSignal }[] = []
  const broken = new Set<number>()
  let fallback = 0
  t.after(() => {
    for (const link of links) link.close()
    lifetime.abort()
    assert.equal(fallback, 0, '不允许回退到默认适配器')
  })

  const profiles: Profile[] = ['a', 'b'].map((key, index) => ({
    id: 'private-' + key + ':' + randomUUID(),
    label: 'private-' + key,
    adapter: {
      id: agent,
      name: agent,
      async models() {
        if (broken.has(index)) throw Error('private-directory-error')
        return cleanCatalog({ data: [{ model: 'shared' }, { model: 'only-' + key }] })
      },
      async run({ model, prompt, signal }) {
        calls.push({ index, prompt, model, signal })
        if (prompt.includes('simulate-error')) throw Error('private-execution-error')
        if (prompt.includes('in-flight'))
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true })
          )
        return '模拟回复'
      }
    }
  }))
  // 即使实现错误，也只能走这个失败桩，绝不执行真实 CLI。
  const unexpected = async (): Promise<never> => {
    fallback++
    throw Error('调用了未选择的默认配置')
  }
  const blocked: TextAgent = { id: agent, name: agent, models: unexpected, run: unexpected }
  const pool = new ProfilePool(
    agent,
    () => profiles,
    () => {},
    lifetime.signal
  )
  const runtime: Runtime = {
    binary: '',
    adapters: { cursor: blocked, pi: blocked },
    profilePools: { [agent]: pool }
  }
  await pool.refresh()
  const ids = pool.snapshot().accounts!.map((row) => row.id)
  assert.equal(ids.length, 2)
  const select = async (...indices: number[]) =>
    pool.configure(
      await pool.validate(
        true,
        indices.map((i) => ids[i])
      )
    )
  await select(0, 1)
  const busy = () => pool.snapshot().accounts!.map((row) => row.busy)

  function device(grant: Grant = '*') {
    const out: Frame[] = []
    let receive!: (packet: unknown) => void
    let end!: () => void
    const link: Link = {
      id: randomUUID(),
      name: '模拟工作机',
      access: { [agent]: grant },
      send(packet) {
        out.push(packet as Frame)
      },
      onMessage(fn) {
        receive = fn
      },
      onClose(fn) {
        end = fn
      },
      close() {
        end()
      }
    }
    links.push(link)
    serveConnection(link, runtime)
    let sid = randomUUID()
    function write(kind: string, fields: object = {}) {
      if (kind === 'start') sid = randomUUID()
      receive({ kind, agent, sid, ...fields })
    }
    async function ask(kind: string, fields: object = {}) {
      const from = out.length
      write(kind, fields)
      const until = Date.now() + 3000
      for (;;) {
        const reply = out.slice(from).find((p) => p.sid === sid && p.event?.type !== 'delta')
        if (reply) {
          const wire = JSON.stringify(out)
          assert.doesNotMatch(wire, /private-|profileId|accountId|busy|adapter|device-text-/i)
          for (const id of ids) assert.ok(!wire.includes(id))
          return reply
        }
        if (Date.now() > until) assert.fail('未收到中心应答 ' + kind)
        await delay(4)
      }
    }
    return {
      id: link.id,
      cancelNow: () => {
        write('prompt', { text: 'cancelled', turn: randomUUID() })
        write('cancel')
      },
      list: () => ask('nativeModels'),
      async models() {
        const { catalog, error } = await ask('nativeModels')
        assert.ok(catalog, error)
        return catalog.data.map((row) => row.model).sort()
      },
      start: async (model: string, fields: object = {}) =>
        (await ask('start', { workspace: '/project', nativeControls: true, model, ...fields })).event!,
      prompt: async (text: string, model?: string, fields: object = {}) =>
        (await ask('prompt', { text, model, turn: randomUUID(), ...fields })).event!,
      pending: () => write('prompt', { text: 'in-flight', turn: randomUUID() }),
      stop: () => write('stop'),
      close: link.close
    }
  }
  return { runtime, device, busy, select, calls, ids, profiles, broken }
}

for (const agent of ['cursor', 'pi'] as const) {
  test(agent + ' 双机同时使用同名模型，当前会话固定配置，重新选择后新会话刷新目录', async (t) => {
    const { device, calls, busy, select } = await fixture(t, agent)
    const one = device(['shared', 'only-a'])
    const two = device()
    assert.deepEqual(await Promise.all([one.models(), two.models()]), [
      ['only-a', 'shared'],
      ['only-a', 'only-b', 'shared']
    ])
    assert.equal((await one.start('only-b')).type, 'closed')
    assert.deepEqual(busy(), [0, 0])
    const started = await Promise.all([one.start('shared'), two.start('shared')])
    assert.deepEqual(
      started.map((r) => r.type),
      ['ready', 'ready']
    )
    assert.deepEqual(busy(), [1, 1])
    const done = await Promise.all([one.prompt('first-workstation'), two.prompt('second-workstation')])
    assert.deepEqual(
      done.map((r) => r.type),
      ['complete', 'complete']
    )
    assert.deepEqual(
      calls.map((call) => call.model),
      ['shared', 'shared']
    )
    const first = calls.find((call) => call.prompt.includes('first-workstation'))!.index
    const second = calls.find((call) => call.prompt.includes('second-workstation'))!.index
    assert.notEqual(first, second)
    two.stop()
    assert.equal(busy()[second], 0)

    await select(second)
    assert.equal((await one.prompt('continue-original')).type, 'complete')
    assert.equal(calls.at(-1)?.index, first)
    assert.ok(calls.at(-1)?.prompt.includes('first-workstation'))
    assert.ok(!calls.at(-1)?.prompt.includes('second-workstation'))
    const exclusive = ['only-a', 'only-b']
    // 上个会话缓存了完整目录，不能凭旧目录重新选中被移出的配置。
    assert.equal((await two.start(exclusive[first])).type, 'closed')
    assert.deepEqual(await two.models(), [exclusive[second], 'shared'])
    assert.equal((await two.start('shared')).type, 'ready')
    assert.equal((await two.prompt('new-window')).type, 'complete')
    assert.equal(calls.at(-1)?.index, second)
    assert.ok(!calls.at(-1)?.prompt.includes('second-workstation'))
    one.close()
    assert.equal(busy()[first], 0)
    assert.equal(busy()[second], 1)
    two.stop()
    assert.deepEqual(busy(), [0, 0])
  })

  test(agent + ' 配置由中心决定，工作机不能指定配置或借模型切换绕过授权', async (t) => {
    const { device, busy, select, calls, ids, profiles } = await fixture(t, agent)
    await select(0)
    const work = device(['shared'])
    const spoof = { profileId: ids[1], accountId: ids[1], profile: profiles[1].id }
    assert.deepEqual(await work.models(), ['shared'])
    assert.equal((await work.start('only-a', spoof)).type, 'closed')
    assert.equal((await work.start('only-b', spoof)).type, 'closed')
    assert.equal((await work.start('shared', spoof)).type, 'ready')
    assert.deepEqual(busy(), [1, 0])
    assert.equal((await work.prompt('allowed', 'shared', spoof)).type, 'complete')
    assert.deepEqual(
      calls.map((r) => r.index),
      [0]
    )
    assert.ok(!calls[0].prompt.includes(ids[1]))
    assert.equal((await work.prompt('not-allowed', 'only-a', spoof)).type, 'failure')
    assert.equal(calls.length, 1)
    assert.deepEqual(busy(), [1, 0])
    assert.equal((await work.prompt('continue', 'shared', spoof)).type, 'complete')
    assert.deepEqual(
      calls.map((r) => [r.index, r.model]),
      [
        [0, 'shared'],
        [0, 'shared']
      ]
    )
    assert.ok(!calls[1].prompt.includes('not-allowed'))
    work.stop()
    assert.deepEqual(busy(), [0, 0])
  })

  test(agent + ' 专属模型不会跨配置切换，执行失败不重放，断开正在执行的会话立即释放', async (t) => {
    const { device, busy, calls } = await fixture(t, agent)
    const work = device()
    await work.models()
    assert.equal((await work.start('only-b')).type, 'ready')
    assert.deepEqual(busy(), [0, 1])
    assert.equal((await work.prompt('cannot-switch', 'only-a')).type, 'failure')
    assert.equal(calls.length, 0)
    assert.deepEqual(busy(), [0, 1])
    assert.equal((await work.prompt('original', 'only-b')).type, 'complete')
    assert.deepEqual([calls[0].index, calls[0].model], [1, 'only-b'])
    work.stop()
    assert.deepEqual(busy(), [0, 0])
    calls.length = 0
    assert.equal((await work.start('shared')).type, 'ready')
    assert.equal((await work.prompt('simulate-error')).type, 'failure')
    assert.equal(calls.length, 1)
    work.pending()
    for (let i = 0; i < 100 && calls.length < 2; i++) await delay(5)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].index, calls[0].index)
    assert.equal(calls[1].signal.aborted, false)
    work.close()
    assert.equal(calls[1].signal.aborted, true)
    assert.deepEqual(busy(), [0, 0])
  })

  test(agent + ' 选中配置目录读取失败时不复用此前缓存、不回退到默认配置', async (t) => {
    const { device, busy, select, calls, broken } = await fixture(t, agent)
    const work = device()
    await work.models()
    await select(1)
    broken.add(1)
    const failed = await work.list()
    assert.ok(failed.error)
    assert.equal(failed.catalog, undefined)
    assert.equal((await work.start('shared')).type, 'closed')
    assert.deepEqual(busy(), [0, 0])
    assert.equal(calls.length, 0)
  })

  test(agent + ' 同负载按空闲轮换，远端指定另一已启用配置不影响分配', async (t) => {
    const { device, calls, busy, ids, profiles } = await fixture(t, agent)
    const work = device()
    await work.models()
    for (const hint of [1, 0, 1]) {
      const fields = { profileId: ids[hint], profile: profiles[hint].id, accountId: ids[hint] }
      assert.equal((await work.start('shared', fields)).type, 'ready')
      assert.equal((await work.prompt('rotation', 'shared', fields)).type, 'complete')
      work.stop()
      assert.deepEqual(busy(), [0, 0])
    }
    assert.deepEqual(
      calls.map((call) => call.index),
      [0, 1, 0]
    )
  })

  test(agent + ' 正在请求目录时更换名单，迟到的旧目录不能返回或用于新会话', async (t) => {
    const { device, select, profiles, calls } = await fixture(t, agent)
    const work = device()
    const adapter = profiles[0].adapter
    const models = adapter.models
    let unblock!: () => void
    const pending = new Promise<void>((resolve) => {
      unblock = resolve
    })
    let queried = false
    adapter.models = async () => {
      queried = true
      await pending
      return models()
    }
    const listing = work.list()
    try {
      for (let i = 0; i < 100 && !queried; i++) await delay(5)
      assert.ok(queried)
      await select(1)
    } finally {
      unblock()
    }
    const stale = await listing
    assert.ok(stale.error)
    assert.equal(stale.catalog, undefined)
    assert.equal((await work.start('only-a')).type, 'closed')
    assert.deepEqual(await work.models(), ['only-b', 'shared'])
    assert.equal((await work.start('shared')).type, 'ready')
    assert.equal((await work.prompt('fresh')).type, 'complete')
    assert.equal(calls[0].index, 1)
  })
}

test('同批次取消未发出的 Pi 请求，无幽灵轮次，之后仍能在原会话继续', async (t) => {
  const { runtime, device, calls } = await fixture(t, 'pi')
  const usage = (runtime.usage = new Usage())
  t.after(() => usage.close())
  usage.configure({ ...defaultUsage(), mode: 'fixed', hourly: 1 })
  const d = device()
  await d.models()
  assert.equal((await d.start('shared')).type, 'ready')
  d.cancelNow()
  await delay(5)
  assert.equal(calls.length, 0)
  assert.equal((await d.prompt('real')).type, 'complete')
  assert.equal((await d.prompt('limited')).type, 'failure')
  const row: Device = { id: d.id, online: true, name: '设备', access: {} }
  usage.view([row])
  assert.equal(row.usage!.today.turns, 1)
  assert.equal(calls.length, 1)
  d.stop()
})
