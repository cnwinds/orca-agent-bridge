import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate as flush, setTimeout as sleep } from 'node:timers/promises'
import type { Link } from '../src/core/transport.ts'
import type { Access, ExtraAgent } from '../src/protocol.ts'
import { serveConnection, type Runtime } from '../src/core/center.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { Diagnostics, sanitize } from '../src/core/diagnostics.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { restrict } from '../src/core/access.ts'
import type { TextAgent } from '../src/agents/types.ts'

const extras = ['dsh', 'opencode', 'claude', 'gemini', 'kimi', 'kiro'] as const

const catalog = cleanCatalog({
  data: [{ model: 'team/default', isDefault: true }, { model: 'team/allowed' }, { model: 'team/other' }]
})
function mockCenter() {
  const calls: string[] = []
  const fixture = (id: string): TextAgent => ({
    id,
    name: id,
    models: async () => {
      calls.push('catalog ' + id)
      return catalog
    },
    run: async ({ model }) => {
      calls.push(id + ' ' + model)
      return 'done'
    }
  })
  const runtime: Runtime & { adapters: Record<'pi' | 'cursor', TextAgent> } = {
    binary: 'unused',
    adapters: {
      ...Object.fromEntries(extras.map((id) => [id, fixture(id)])),
      pi: fixture('pi'),
      cursor: fixture('cursor')
    }
  }
  return { calls, runtime }
}
async function until(check: () => unknown) {
  for (let i = 0; i < 1000 && !check(); i++) await sleep(5)
  assert.ok(check())
}

function setup(access: Access, center = mockCenter()) {
  const out: any[] = []
  let receive!: (v: unknown) => void
  let end!: () => void
  let closed = false
  const link: Link = {
    id: randomUUID(),
    name: '工作机',
    access,
    send: (data) => {
      out.push(data)
    },
    close: () => {
      closed = true
      end()
    },
    onMessage: (fn) => {
      receive = fn
    },
    onClose: (fn) => {
      end = fn
    }
  }
  serveConnection(link, center.runtime)
  const sid = randomUUID()
  function packet(kind: string, fields: Record<string, unknown> = {}) {
    receive({ kind, sid, ...fields })
  }
  const start = (f: Record<string, unknown>) =>
    packet('start', { model: '', workspace: process.cwd(), ...f })
  async function models(agent: ExtraAgent) {
    const requestId = randomUUID()
    packet('nativeModels', { agent, sid: requestId })
    await flush()
    const response = out.at(-1)
    assert.equal(response.kind, 'nativeModels')
    assert.equal(response.sid, requestId)
    assert.equal(response.agent, agent)
    assert.ok(response.catalog)
    return response.catalog.data.map((row: { model: string }) => row.model)
  }
  // 发送一条消息，返回本轮的结算。
  async function ask(fields: Record<string, unknown> = {}) {
    const from = out.length
    packet('prompt', { text: 'first', turn: randomUUID(), ...fields })
    const reply = () =>
      out
        .slice(from)
        .find(
          (p) =>
            p.sid === (fields.sid ?? sid) && ['complete', 'failure', 'closed'].includes(p.event?.type)
        )
    await until(reply)
    return reply().event
  }
  async function first() {
    assert.equal(out.at(-1)?.event?.type, 'ready')
    assert.deepEqual(await ask(), { type: 'complete', text: 'done' })
  }
  return {
    packet,
    start,
    link,
    calls: center.calls,
    out,
    models,
    ask,
    first,
    raw: (data: unknown) => receive(data),
    closed: () => closed
  }
}
function deniedCatalog(reply: Record<string, unknown>) {
  assert.equal(reply.kind, 'nativeModels')
  assert.match(String(reply.error), /未授权/)
  assert.equal(Object.hasOwn(reply, 'version'), false)
  assert.equal(Object.hasOwn(reply, 'catalog'), false)
}
test('空授权仅能获得版本信息，不能探测模型、通过旧版报文或伪造权限启动', () => {
  const { out, packet, start, calls } = setup({})
  assert.deepEqual(
    { agy: false, ...out[0] },
    {
      kind: 'nativeFeatures',
      version: 1,
      deviceUpdates: 1,
      sessions: 8,
      chat: 1,
      autoUpdate: true,
      release: '',
      agents: [],
      agy: false
    }
  )
  for (const flags of [{}, { agy: true }, { agent: 'pi' }, { agent: 'cursor' }]) {
    packet('nativeModels', flags)
    deniedCatalog(out.at(-1))
    assert.deepEqual(Object.keys(out.at(-1)).sort(), ['error', 'kind', 'sid'])
    start({ ...flags, access: { codex: '*' }, nativeControls: true, fullAccess: true })
    assert.equal(out.at(-1).event.type, 'closed')
  }
  assert.deepEqual(calls, [])
})
test('中转需要独立授权，不能要求完全访问、恢复线程或再次中转', async (t) => {
  const bridge = setup({ pi: '*' })
  t.after(() => bridge.link.close())
  await bridge.models('pi')
  const request = {
    agent: 'pi',
    model: 'team/allowed',
    nativeControls: true,
    fullAccess: false,
    relayed: true
  }
  for (const extra of [
    {},
    { fullAccess: true },
    { thread: randomUUID() },
    { nativeControls: false },
    { model: 'relay/' + 'a'.repeat(64) },
    { model: '' }
  ]) {
    const sid = randomUUID()
    bridge.start({ ...request, ...extra, sid })
    assert.equal(bridge.out.at(-1).sid, sid)
    assert.equal(bridge.out.at(-1).event.type, 'closed')
    bridge.link.canRelay = true
  }
  assert.deepEqual(bridge.calls, ['catalog pi'])
  assert.equal(bridge.closed(), false)
})

test('Antigravity 兼容标记仅随当前设备授权出现，空列表不启用服务', (t) => {
  const home = setup({ antigravity: ['team/allowed'] })
  const work = setup({ antigravity: [], pi: '*' })
  t.after(() => {
    home.link.close()
    work.link.close()
  })
  assert.equal(home.out[0].agy, true)
  assert.deepEqual(home.out[0].agents, ['antigravity'])
  assert.notEqual(work.out[0].agy, true)
  assert.deepEqual(work.out[0].agents, ['pi'])
  work.packet('nativeModels', { agy: true })
  deniedCatalog(work.out.at(-1))
  work.link.access = { pi: '*', antigravity: '*' }
  work.link.announce?.()
  assert.equal(work.out.at(-1).agy, true)
  assert.deepEqual(work.out.at(-1).agents, ['antigravity', 'pi'])
  assert.equal(home.out.length, 1)
})

test('同一中心两台设备只看见各自智能体，跨设备伪造权限不能探测、启动或转发首轮', async (t) => {
  const center = mockCenter()
  const home = setup({ pi: '*' }, center)
  const work = setup({ cursor: ['team/allowed'] }, center)
  t.after(() => {
    home.link.close()
    work.link.close()
  })
  assert.deepEqual(home.out[0].agents, ['pi'])
  assert.deepEqual(work.out[0].agents, ['cursor'])
  assert.notEqual(home.out[0].agy, true)
  assert.notEqual(work.out[0].agy, true)
  assert.deepEqual(await home.models('pi'), ['team/default', 'team/allowed', 'team/other'])
  assert.deepEqual(await work.models('cursor'), ['team/allowed'])
  for (const [device, agent] of [
    [home, 'cursor'],
    [work, 'pi']
  ] as const) {
    const flags = {
      agent,
      nativeControls: true,
      model: 'team/allowed',
      fullAccess: true,
      access: { [agent]: '*' }
    }
    device.packet('nativeModels', flags)
    deniedCatalog(device.out.at(-1))
    device.start(flags)
    assert.equal(device.out.at(-1).event.type, 'closed')
    device.packet('prompt', { turn: randomUUID(), text: 'unapproved', ...flags })
  }
  assert.deepEqual(center.calls, ['catalog pi', 'catalog cursor'])
  home.start({ agent: 'pi', nativeControls: true })
  work.start({ agent: 'cursor', nativeControls: true })
  await home.first()
  await work.first()
  assert.deepEqual(center.calls, [
    'catalog pi',
    'catalog cursor',
    'pi team/default',
    'cursor team/allowed'
  ])
})

test('不同设备共享同一智能体时目录分别过滤，缓存命中仍按最新授权判断首轮模型', async (t) => {
  const center = mockCenter()
  const home = setup({ pi: ['team/allowed'] }, center)
  const work = setup({ pi: ['team/other'] }, center)
  t.after(() => {
    home.link.close()
    work.link.close()
  })
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await home.models('pi'), ['team/allowed'])
    assert.deepEqual(await work.models('pi'), ['team/other'])
  }
  assert.deepEqual(center.calls, ['catalog pi', 'catalog pi'])
  const flags = { agent: 'pi', nativeControls: true }
  home.start({ ...flags, model: 'team/other' })
  assert.equal(home.out.at(-1).event.type, 'closed')
  work.start(flags)
  assert.equal(work.out.at(-1).event.model, 'team/other')
  const refused = await work.ask({ text: 'denied', model: 'team/allowed', fullAccess: true })
  assert.equal(refused.type, 'failure')
  assert.match(refused.text, /未授权/)
  assert.deepEqual(center.calls, ['catalog pi', 'catalog pi'])
  home.link.access = { pi: ['team/default', 'team/allowed'] }
  home.link.announce?.()
  assert.deepEqual(await home.models('pi'), ['team/default', 'team/allowed'])
  assert.deepEqual(await work.models('pi'), ['team/other'])
  home.start({ ...flags, model: 'team/allowed' })
  await home.first()
  // 被拒绝的会话仍然保留，换回已授权的模型即可继续。
  assert.equal((await work.ask({ model: 'team/other' })).type, 'complete')
  assert.deepEqual(center.calls, ['catalog pi', 'catalog pi', 'pi team/allowed', 'pi team/other'])
})

test('目录查询未完成时拒绝重复请求，撤销授权后迟到结果也不能进入缓存', async (t) => {
  const device = setup({ pi: '*' })
  t.after(() => device.link.close())
  const sid = randomUUID()
  const concurrent = randomUUID()
  device.packet('nativeModels', { agent: 'pi', sid })
  device.packet('nativeModels', { agent: 'pi', sid: concurrent })
  const busy = device.out.at(-1)
  assert.equal(busy.sid, concurrent)
  assert.ok(busy.error)
  assert.equal(busy.catalog, undefined)
  device.link.access = {}
  await flush()
  const late = device.out.at(-1)
  assert.equal(late.sid, sid)
  deniedCatalog(late)
  assert.deepEqual(device.calls, ['catalog pi'])
  device.link.access = { pi: ['team/other'] }
  device.link.announce?.()
  assert.deepEqual(await device.models('pi'), ['team/other'])
  assert.deepEqual(device.calls, ['catalog pi', 'catalog pi'])
})

test('已就绪后授权被收回，首轮省略模型时也要重新检查当前权限', async (t) => {
  const device = setup({ cursor: '*' })
  t.after(() => device.link.close())
  const flags = { agent: 'cursor', nativeControls: true, model: 'team/default' }
  device.start(flags)
  assert.equal(device.out.at(-1).event.type, 'closed')
  await device.models('cursor')
  device.start(flags)
  assert.equal(device.out.at(-1).event.type, 'ready')
  device.link.access = { cursor: ['team/other'] }
  assert.equal((await device.ask({ text: 'denied' })).type, 'failure')
  assert.deepEqual(device.calls, ['catalog cursor'])
  assert.equal((await device.ask({ model: 'team/other' })).type, 'complete')
  assert.deepEqual(device.calls, ['catalog cursor', 'cursor team/other'])
})

test('收紧授权只结束失去授权的会话，仍有权的空闲和执行中会话继续可用', async (t) => {
  const center = mockCenter()
  const diagnostics = (center.runtime.diagnostics = new Diagnostics(
    new DiagnosticStore(undefined, sanitize)
  ))
  const signals = new Map<string, AbortSignal>()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  for (const id of ['pi', 'cursor'] as const)
    center.runtime.adapters[id].run = async ({ model, signal }) => {
      signals.set(id + ' ' + model, signal)
      await gate
      return 'done'
    }
  const device = setup({ pi: '*', cursor: '*' }, center)
  t.after(() => device.link.close())
  await device.models('pi')
  await device.models('cursor')
  function open(agent: string, model: string) {
    const sid = randomUUID()
    device.start({ sid, agent, model, nativeControls: true })
    assert.equal(device.out.at(-1).event.type, 'ready')
    return sid
  }
  const idleLost = open('pi', 'team/default')
  const idleKept = open('pi', 'team/allowed')
  const busyLost = device.ask({ sid: open('pi', 'team/default') })
  const busyKept = device.ask({ sid: open('cursor', 'team/other') })
  await until(() => signals.size === 2)

  const from = device.out.length
  device.link.access = { pi: ['team/allowed'], cursor: ['team/other'] }
  device.link.restricted!()
  const ended = device.out.slice(from)
  assert.deepEqual(
    ended.map((p) => p.event.type),
    ['closed', 'closed']
  )
  assert.equal(ended[0].sid, idleLost)
  assert.match((await busyLost).text, /未授权/)
  assert.equal(signals.get('pi team/default')!.aborted, true)
  assert.equal(signals.get('cursor team/other')!.aborted, false)
  const page = await diagnostics.query({}, [])
  assert.deepEqual(
    page.rows.map((r) => r.code),
    ['ACCESS_REVOKED', 'ACCESS_REVOKED']
  )

  // 已结束的会话不再接收消息，其余会话照常完成。
  device.packet('prompt', { sid: idleLost, text: 'denied', turn: randomUUID() })
  release()
  assert.equal((await busyKept).type, 'complete')
  assert.equal((await device.ask({ sid: idleKept })).type, 'complete')
  assert.deepEqual([...signals.keys()], ['pi team/default', 'cursor team/other', 'pi team/allowed'])
  assert.equal(device.closed(), false)
})

test('会话准备期间收紧其他授权，不结束仍有权的会话', async (t) => {
  const center = mockCenter()
  let preparing: Promise<void> | undefined
  center.runtime.ensureCli = async () => preparing
  const device = setup({ pi: ['team/allowed'], cursor: '*' }, center)
  t.after(() => device.link.close())
  await device.models('pi')
  let release!: () => void
  preparing = new Promise((resolve) => {
    release = resolve
  })
  device.start({ agent: 'pi', model: 'team/allowed', nativeControls: true })
  const from = device.out.length
  device.link.access = { pi: ['team/allowed'] }
  device.link.restricted!()
  release()
  await until(() => device.out.length > from)
  assert.equal(device.out.at(-1).event.type, 'ready')
  await device.first()
})

test('同一工作机可同时进行多个会话，超限、出错或目录读取只影响对应的请求', async (t) => {
  const center = mockCenter()
  const running = new Map<string, () => void>()
  const sids = Array.from({ length: 8 }, () => randomUUID())
  const extra = randomUUID()
  center.runtime.adapters.pi.run = ({ prompt }) =>
    new Promise((resolve) => {
      const sid = [...sids, extra].find((id) => prompt.includes(id))!
      running.set(sid, () => resolve('答 ' + sid))
    })
  const device = setup({ pi: '*' }, center)
  t.after(() => device.link.close())
  await device.models('pi')
  const flags = { agent: 'pi', nativeControls: true, model: 'team/default' }
  const events = (sid: string) => device.out.filter((p) => p.sid === sid).map((p) => p.event?.type)
  for (const sid of sids) {
    device.start({ ...flags, sid })
    device.packet('prompt', { sid, text: sid, turn: randomUUID() })
  }
  await until(() => running.size === 8)
  device.start({ ...flags, sid: extra })
  assert.equal(device.out.at(-1).event.type, 'closed')
  assert.match(device.out.at(-1).event.text, /已达 8 个/)
  // 会话进行中也能读取目录。
  assert.equal((await device.models('pi')).length, 3)
  // 执行中收到的坏消息只忽略这一条，本轮照常完成。
  const [stopped, ...rest] = sids
  device.packet('prompt', { sid: rest[0], text: 5, turn: 'bad' })
  assert.deepEqual(events(rest[0]), ['ready'])
  device.packet('stop', { sid: stopped })
  // 腾出的位置可以立即使用。
  device.start({ ...flags, sid: extra })
  assert.equal(device.out.at(-1).event.type, 'ready')
  for (const sid of rest.reverse()) running.get(sid)!()
  await sleep(20)
  for (const sid of rest) {
    const last = device.out.filter((p) => p.sid === sid).at(-1)
    assert.deepEqual([last.event.type, last.event.text], ['complete', '答 ' + sid])
  }
  running.get(stopped)!()
  await flush()
  assert.ok(!events(stopped).includes('complete'))
  // 重复的启动请求不影响已有会话。
  const count = device.out.length
  device.start({ ...flags, sid: extra })
  assert.equal(device.out.length, count)
  const answer = device.ask({ sid: extra, text: extra })
  await until(() => running.has(extra))
  running.get(extra)!()
  assert.deepEqual(await answer, { type: 'complete', text: '答 ' + extra })
  assert.equal(device.closed(), false)
})

test('单个坏包只记录诊断，不断开连接，也不影响空闲和执行中的会话', async (t) => {
  const center = mockCenter()
  const diagnostics = (center.runtime.diagnostics = new Diagnostics(
    new DiagnosticStore(undefined, sanitize)
  ))
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  center.runtime.adapters.cursor.run = async () => {
    await gate
    return 'done'
  }
  const device = setup({ pi: '*', cursor: '*' }, center)
  t.after(() => device.link.close())
  await device.models('pi')
  await device.models('cursor')
  const [idle, busy] = [randomUUID(), randomUUID()]
  const flags = { nativeControls: true, model: 'team/default' }
  device.start({ ...flags, agent: 'pi', sid: idle })
  device.start({ ...flags, agent: 'cursor', sid: busy })
  const running = device.ask({ sid: busy })
  const from = device.out.length
  const broken = [
    null,
    'text',
    [],
    { kind: 'prompt' },
    { kind: 'prompt', sid: 'short' },
    { kind: 'nativeModels', sid: randomUUID(), agent: 'other' },
    { kind: 'start', sid: idle, agent: 'pi' }
  ]
  for (const packet of broken) device.raw(packet)
  device.packet('unknown', { sid: idle })
  device.packet('result', { sid: busy, data: { method: 'initialize' } })
  assert.equal(device.out.length, from)
  const page = await diagnostics.query({ code: 'PROTOCOL_INVALID' }, [])
  assert.equal(page.rows.filter((r) => r.stage === 'connect').length, broken.length)

  const failed = await device.ask({ sid: idle, text: 5 })
  assert.equal(failed.type, 'failure')
  assert.equal((await device.ask({ sid: idle })).type, 'complete')
  release()
  assert.equal((await running).type, 'complete')
  assert.deepEqual(device.calls, ['catalog pi', 'catalog cursor', 'pi team/default'])
  assert.equal(device.closed(), false)
})

test('未知或冲突的服务不能回落到 Codex，只拒绝这一次启动', async () => {
  for (const item of [
    { agent: 'other' },
    { agent: 'pi', agy: true },
    { agent: '__proto__' },
    { agent: null },
    { agy: 'false' }
  ]) {
    const srv = setup({ codex: '*', pi: '*' })
    srv.start(item)
    assert.equal(srv.out.at(-1).event.type, 'closed')
    assert.match(srv.out.at(-1).event.text, /协议/)
    assert.deepEqual(srv.calls, [])
    assert.equal(srv.closed(), false)
    await srv.models('pi')
    srv.start({ agent: 'pi', nativeControls: true })
    await srv.first()
    srv.link.close()
  }
})
test('旧客户端直接请求未授权的 Codex 模型被中心拒绝', () => {
  const { start, out } = setup({ codex: ['allowed'] })
  for (const model of ['other', 'bridge-default']) {
    start({ model })
    assert.equal(out.at(-1).event.type, 'closed')
    assert.match(out.at(-1).event.text, /未授权/)
  }
  assert.throws(() => restrict(catalog, ['missing']))
})
for (const agent of ['cursor', 'pi'] as const)
  test(agent + ' 过滤默认模型，校验启动和后续换模，不能从另一服务借用同名模型', async () => {
    const { link, calls, out, packet, start, first, ask } = setup({
      [agent]: ['team/allowed', 'team/other']
    })
    try {
      assert.deepEqual(out[0].agents, [agent])
      const flags = { nativeControls: true, agent }
      packet('nativeModels', { agent })
      await sleep(2)
      assert.equal(out.at(-1).catalog.model, 'team/allowed')
      assert.deepEqual(
        out.at(-1).catalog.data.map((m: any) => m.model),
        ['team/allowed', 'team/other']
      )
      assert.ok(!JSON.stringify(out).includes('team/default'))
      for (const bad of [
        { ...flags, model: 'team/default' },
        { ...flags, agent: agent === 'pi' ? 'cursor' : 'pi', model: 'team/allowed' }
      ]) {
        start(bad)
        assert.equal(out.at(-1).event.type, 'closed')
      }
      start(flags)
      assert.equal(out.at(-1).event.model, 'team/allowed')
      await first()
      assert.equal((await ask({ text: 'second', model: 'team/other' })).type, 'complete')
      const ran = ['catalog ' + agent, agent + ' team/allowed', agent + ' team/other']
      const refused = await ask({ text: 'third', model: 'team/default' })
      assert.equal(refused.type, 'failure')
      assert.match(refused.text, /未授权/)
      assert.deepEqual(calls, ran)
      assert.equal((await ask({ text: 'fourth', model: 'team/allowed' })).type, 'complete')
      assert.deepEqual(calls, [...ran, agent + ' team/allowed'])
    } finally {
      link.close()
    }
  })
test('新增服务默认关闭，白名单与会话按设备和智能体隔离', async () => {
  for (const agent of extras) {
    const off = setup({ pi: '*' })
    off.packet('nativeModels', { agent })
    deniedCatalog(off.out.at(-1))
    assert.deepEqual(off.calls, [])
    const allowed = setup({ [agent]: ['team/allowed'] })
    assert.deepEqual(allowed.out[0].agents, [agent])
    assert.deepEqual(await allowed.models(agent), ['team/allowed'])
    allowed.start({ agent, nativeControls: true, model: 'team/allowed' })
    await allowed.first()
    assert.deepEqual(allowed.calls, ['catalog ' + agent, agent + ' team/allowed'])
    allowed.packet('stop')
  }
})
