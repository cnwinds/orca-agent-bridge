import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { TextAgent } from '../src/agents/types.ts'
import { serveConnection, type Runtime } from '../src/core/center.ts'
import { Maintenance } from '../src/core/maintenance.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { RelayDirectory } from '../src/core/relay.ts'
import type { Link } from '../src/core/transport.ts'

type Packet = Record<string, any>
type DrainRuntime = Runtime & { maintenance: Maintenance }

const statusOf = (maintenance: Maintenance) => {
  const status = maintenance.status()
  return { sessions: status.sessions, busy: status.busy, draining: status.draining }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function until<T>(check: () => T | undefined | false, label: string): Promise<T> {
  const deadline = Date.now() + 5000
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() > deadline) assert.fail('等待超时：' + label)
    await delay(5)
  }
}

function device(
  runtime: Runtime,
  access: Link['access'],
  options: { relays?: string[]; canRelay?: boolean } = {}
) {
  const out: Packet[] = []
  let receive!: (packet: unknown) => void
  let end!: () => void
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    end()
  }
  const link: Link = {
    id: randomUUID(),
    name: '模拟工作机',
    access,
    ...(options.relays ? { relays: options.relays } : {}),
    ...(options.canRelay ? { canRelay: true } : {}),
    send: (packet) => {
      out.push(packet as Packet)
    },
    onMessage: (fn) => {
      receive = fn
    },
    onClose: (fn) => {
      end = fn
    },
    close
  }
  serveConnection(link, runtime)
  return {
    id: link.id,
    out,
    send: (packet: Packet) => receive(packet),
    close,
    async event(sid: string, from: number, label: string) {
      return until(
        () =>
          out
            .slice(from)
            .find(
              (packet) => packet.sid === sid && packet.kind === 'event' && packet.event?.type !== 'delta'
            ),
        label
      )
    },
    async reply(sid: string, from: number, label: string) {
      return until(
        () => out.slice(from).find((packet) => packet.sid === sid && packet.kind === 'nativeModels'),
        label
      )
    }
  }
}

function directRuntime(maintenance: Maintenance) {
  const state: {
    gate?: ReturnType<typeof deferred>
    hold?: ReturnType<typeof deferred>
    toolCalls: number
    runs: string[]
  } = { toolCalls: 0, runs: [] }
  const adapter: TextAgent = {
    id: 'pi',
    name: 'Pi',
    models: async () => cleanCatalog({ data: [{ model: 'shared' }] }),
    async run({ prompt, signal }) {
      state.runs.push(prompt)
      if (prompt.includes('hold-token')) {
        await Promise.race([
          state.hold!.promise,
          new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true })
          )
        ])
        if (signal.aborted) throw Error('cancelled')
        return '完成'
      }
      if (prompt.includes('tool-token') && state.toolCalls++ === 0) {
        const nonce = /"bridge":"([a-f0-9]{32})"/.exec(prompt)?.[1]
        assert.ok(nonce, '提示中缺少工具校验值')
        return JSON.stringify({
          bridge: nonce,
          tool: 'write_file',
          args: { path: 'a.txt', content: 'x' }
        })
      }
      return '完成'
    }
  }
  const runtime: DrainRuntime = {
    binary: '',
    adapters: { pi: adapter },
    maintenance,
    ensureCli: async () => {
      if (state.gate) await state.gate.promise
    }
  }
  return { runtime, state }
}

async function directModels(dev: ReturnType<typeof device>) {
  const sid = randomUUID()
  const from = dev.out.length
  dev.send({ kind: 'nativeModels', sid, agent: 'pi' })
  const reply = await dev.reply(sid, from, '等待目录')
  assert.equal(reply.error, undefined)
  return reply
}

async function directStart(dev: ReturnType<typeof device>, sid: string) {
  const from = dev.out.length
  dev.send({
    kind: 'start',
    sid,
    agent: 'pi',
    model: 'shared',
    workspace: '/project',
    nativeControls: true
  })
  return dev.event(sid, from, '等待就绪')
}

test(
  '中心直连会话按启动、工具执行和请求阶段计数，排空时已有请求自然完成',
  { timeout: 15000 },
  async () => {
    const maintenance = new Maintenance()
    const { runtime, state } = directRuntime(maintenance)
    const dev = device(runtime, { pi: '*' })
    try {
      assert.deepEqual(statusOf(maintenance), { sessions: 0, busy: 0, draining: false })
      const list = await directModels(dev)
      assert.deepEqual(
        list.catalog.data.map((row: Packet) => row.model),
        ['shared']
      )
      assert.deepEqual(statusOf(maintenance), { sessions: 0, busy: 0, draining: false })

      // 启动阶段（目录与 CLI 准备）计入 busy，就绪后不计。
      const sid = randomUUID()
      state.gate = deferred()
      const fromStart = dev.out.length
      dev.send({
        kind: 'start',
        sid,
        agent: 'pi',
        model: 'shared',
        workspace: '/project',
        nativeControls: true
      })
      await until(
        () => statusOf(maintenance).sessions === 1 && statusOf(maintenance).busy === 1,
        '启动阶段应计为忙碌'
      )
      assert.equal(statusOf(maintenance).draining, false)
      state.gate.resolve()
      state.gate = undefined
      const ready = await dev.event(sid, fromStart, '等待就绪')
      assert.equal(ready.event.type, 'ready')
      assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 0, draining: false })

      // 等待工作机工具结果期间仍算 busy。
      const toolTurn = randomUUID()
      const fromTool = dev.out.length
      dev.send({ kind: 'prompt', sid, turn: toolTurn, text: 'tool-token' })
      const tool = await until(
        () => dev.out.slice(fromTool).find((packet) => packet.sid === sid && packet.kind === 'agyTool'),
        '等待工具请求'
      )
      assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 1, draining: false })
      dev.send({ kind: 'agyResult', sid, id: tool.id, turn: tool.turn, output: 'ok' })
      const toolDone = await dev.event(sid, fromTool, '等待工具轮完成')
      assert.equal(toolDone.event.type, 'complete')
      assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 0, draining: false })

      // 流式请求执行期间开始排空，已有请求继续直至自然完成。
      state.hold = deferred()
      const fromHold = dev.out.length
      dev.send({ kind: 'prompt', sid, turn: randomUUID(), text: 'hold-token' })
      await until(() => statusOf(maintenance).busy === 1, '请求期间应计为忙碌')
      maintenance.begin()
      assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 1, draining: true })
      assert.ok(state.runs.some((prompt) => prompt.includes('hold-token')))
      state.hold.resolve()
      const held = await dev.event(sid, fromHold, '等待已有请求完成')
      assert.equal(held.event.type, 'complete')
      assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 0, draining: true })
      maintenance.cancel()
      assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 0, draining: false })
    } finally {
      dev.close()
      state.gate?.resolve()
      state.hold?.resolve()
    }
    await until(
      () => statusOf(maintenance).sessions === 0 && statusOf(maintenance).busy === 0,
      '断开后清理计数'
    )
  }
)

test('中心排空期间拒绝新会话和已就绪会话的新请求，取消后恢复', { timeout: 15000 }, async () => {
  const maintenance = new Maintenance()
  const { runtime, state } = directRuntime(maintenance)
  const one = device(runtime, { pi: '*' })
  const two = device(runtime, { pi: '*' })
  try {
    // 先准备目录，确保后续拒绝只来自排空。
    await directModels(one)
    await directModels(two)
    const sid = randomUUID()
    assert.equal((await directStart(one, sid)).event.type, 'ready')
    assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 0, draining: false })

    maintenance.begin()
    assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 0, draining: true })

    // 排空期间拒绝新 start，且不增加会话。
    const deniedSid = randomUUID()
    const fromDenied = two.out.length
    two.send({
      kind: 'start',
      sid: deniedSid,
      agent: 'pi',
      model: 'shared',
      workspace: '/project',
      nativeControls: true
    })
    const refused = await two.event(deniedSid, fromDenied, '等待拒绝新会话')
    assert.equal(refused.event.type, 'closed')
    assert.ok(typeof refused.event.text === 'string' && refused.event.text.length > 0)
    assert.equal(statusOf(maintenance).sessions, 1)
    assert.equal(statusOf(maintenance).busy, 0)

    // 排空期间拒绝已就绪会话的新 prompt，不调用适配器。
    const before = state.runs.length
    const fromPrompt = one.out.length
    const ref = 'ERR-1234567890ABCDEF'
    one.send({ kind: 'prompt', sid, turn: randomUUID(), text: 'tool-token', ref })
    const rejected = await until(
      () =>
        one.out
          .slice(fromPrompt)
          .find(
            (packet) =>
              packet.sid === sid &&
              packet.kind === 'event' &&
              (packet.event?.type === 'failure' || packet.event?.type === 'closed')
          ),
      '等待拒绝新请求'
    )
    assert.ok(typeof rejected.event.text === 'string' && rejected.event.text.length > 0)
    assert.deepEqual(rejected.diagnostic, { code: 'CENTER_UPDATING', ref })
    assert.equal(state.runs.length, before)
    assert.equal(statusOf(maintenance).busy, 0)

    maintenance.cancel()
    assert.equal(statusOf(maintenance).draining, false)

    // 取消排空后可新建会话并正常请求。
    const resumedSid = randomUUID()
    assert.equal((await directStart(two, resumedSid)).event.type, 'ready')
    assert.equal(statusOf(maintenance).busy, 0)
    const fromResumed = two.out.length
    two.send({ kind: 'prompt', sid: resumedSid, turn: randomUUID(), text: '普通请求' })
    const completed = await two.event(resumedSid, fromResumed, '等待恢复请求')
    assert.equal(completed.event.type, 'complete')
    assert.equal(statusOf(maintenance).busy, 0)
    assert.ok(statusOf(maintenance).sessions >= 1)
  } finally {
    one.close()
    two.close()
  }
  await until(
    () => statusOf(maintenance).sessions === 0 && statusOf(maintenance).busy === 0,
    '断开后清理计数'
  )
})

test('中心直连会话在请求中断开时释放会话和忙碌计数', { timeout: 10000 }, async () => {
  const maintenance = new Maintenance()
  const { runtime, state } = directRuntime(maintenance)
  const dev = device(runtime, { pi: '*' })
  try {
    await directModels(dev)
    const sid = randomUUID()
    assert.equal((await directStart(dev, sid)).event.type, 'ready')
    state.hold = deferred()
    dev.send({ kind: 'prompt', sid, turn: randomUUID(), text: 'hold-token' })
    await until(
      () => statusOf(maintenance).sessions === 1 && statusOf(maintenance).busy === 1,
      '请求期间应计为忙碌'
    )
    dev.close()
    await until(
      () => statusOf(maintenance).sessions === 0 && statusOf(maintenance).busy === 0,
      '请求中断开应清理计数'
    )
  } finally {
    dev.close()
    state.hold?.resolve()
  }
})

function relayFixture(maintenance: Maintenance) {
  const sent: Packet[] = []
  let deliver: ((packet: Packet) => void) | undefined
  let upstreamClosed = 0
  const upstream = {
    concurrent: true,
    forward(_agent: string, receive: (packet: Packet) => void) {
      deliver = receive
      return {
        send(packet: Packet) {
          sent.push(packet)
        },
        close() {
          upstreamClosed++
        }
      }
    }
  }
  const relay = new RelayDirectory()
  const peer = {
    center: upstream,
    source: 'mock-upstream',
    view: { canRelay: true },
    windows: { pi: cleanCatalog({ data: [{ model: 'shared' }] }) },
    offers: () => true
  }
  relay.refresh([peer as unknown as Parameters<RelayDirectory['refresh']>[0][number]], () => '上游')
  const [route] = relay.models()
  assert.ok(route, '中转目录应包含上游模型')
  const wire = 'relay/' + route.id.slice(6)
  const runtime: DrainRuntime = { binary: '', relay, maintenance }
  return {
    runtime,
    route,
    wire,
    sent,
    reply: (packet: Packet) => deliver!(packet),
    get closed() {
      return upstreamClosed
    }
  }
}

async function relayModels(dev: ReturnType<typeof device>) {
  const sid = randomUUID()
  const from = dev.out.length
  dev.send({ kind: 'nativeModels', sid, agent: 'pi' })
  const reply = await dev.reply(sid, from, '等待中转目录')
  assert.equal(reply.error, undefined)
  return reply
}

async function relayStart(dev: ReturnType<typeof device>, sid: string, model: string) {
  const from = dev.out.length
  dev.send({
    kind: 'start',
    sid,
    agent: 'pi',
    model,
    workspace: '/project',
    nativeControls: true,
    fullAccess: false
  })
  return dev.event(sid, from, '等待中转就绪')
}

test(
  '中心中转会话按打开和请求阶段计数，排空时已有请求自然完成并清理断开会话',
  { timeout: 15000 },
  async () => {
    const maintenance = new Maintenance()
    const relay = relayFixture(maintenance)
    const dev = device(relay.runtime, {}, { relays: [relay.route.id], canRelay: true })
    try {
      const catalog = await relayModels(dev)
      assert.deepEqual(
        catalog.catalog.data.map((row: Packet) => row.model),
        [relay.wire]
      )
      assert.deepEqual(statusOf(maintenance), { sessions: 0, busy: 0, draining: false })

      // 打开上游会话期间计入 busy。
      const sid = randomUUID()
      const fromStart = dev.out.length
      dev.send({
        kind: 'start',
        sid,
        agent: 'pi',
        model: relay.wire,
        workspace: '/project',
        nativeControls: true,
        fullAccess: false
      })
      await until(() => relay.sent.some((packet) => packet.kind === 'start'), '等待上游 start')
      await until(
        () => statusOf(maintenance).sessions === 1 && statusOf(maintenance).busy === 1,
        '打开阶段应计为忙碌'
      )
      relay.reply({ kind: 'event', event: { type: 'ready', model: 'shared', fullAccess: false } })
      const ready = await dev.event(sid, fromStart, '等待中转就绪')
      assert.equal(ready.event.type, 'ready')
      assert.equal(ready.event.model, relay.wire)
      assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 0, draining: false })

      // 请求转发期间 busy，开始排空后仍等待上游自然完成。
      const fromPrompt = dev.out.length
      dev.send({ kind: 'prompt', sid, turn: randomUUID(), text: '中转请求' })
      await until(() => relay.sent.some((packet) => packet.kind === 'prompt'), '等待上游请求')
      assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 1, draining: false })
      maintenance.begin()
      assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 1, draining: true })
      relay.reply({ kind: 'event', event: { type: 'complete', text: '完成' } })
      const done = await dev.event(sid, fromPrompt, '等待中转请求完成')
      assert.equal(done.event.type, 'complete')
      assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 0, draining: true })
      maintenance.cancel()
      assert.equal(statusOf(maintenance).draining, false)

      // 取消排空后新请求可执行，请求中断开应释放会话和忙碌计数。
      const before = relay.sent.filter((packet) => packet.kind === 'prompt').length
      dev.send({ kind: 'prompt', sid, turn: randomUUID(), text: '断开前请求' })
      await until(
        () => relay.sent.filter((packet) => packet.kind === 'prompt').length > before,
        '等待第二次上游请求'
      )
      await until(() => statusOf(maintenance).busy === 1, '请求期间应计为忙碌')
      dev.close()
      await until(
        () => statusOf(maintenance).sessions === 0 && statusOf(maintenance).busy === 0,
        '中转会话断开后应清理计数'
      )
      assert.ok(relay.closed >= 1, '断开后应关闭上游转发通道')
    } finally {
      dev.close()
    }
  }
)

test('中心排空期间拒绝中转的新会话和新请求', { timeout: 15000 }, async () => {
  const maintenance = new Maintenance()
  const relay = relayFixture(maintenance)
  const one = device(relay.runtime, {}, { relays: [relay.route.id], canRelay: true })
  const two = device(relay.runtime, {}, { relays: [relay.route.id], canRelay: true })
  try {
    await relayModels(one)
    await relayModels(two)
    const sid = randomUUID()
    const fromStart = one.out.length
    one.send({
      kind: 'start',
      sid,
      agent: 'pi',
      model: relay.wire,
      workspace: '/project',
      nativeControls: true,
      fullAccess: false
    })
    await until(() => relay.sent.some((packet) => packet.kind === 'start'), '等待上游 start')
    relay.reply({ kind: 'event', event: { type: 'ready', model: 'shared', fullAccess: false } })
    assert.equal((await one.event(sid, fromStart, '等待中转就绪')).event.type, 'ready')

    maintenance.begin()
    assert.deepEqual(statusOf(maintenance), { sessions: 1, busy: 0, draining: true })

    // 排空期间拒绝新 start，不向上游发起会话。
    const starts = relay.sent.filter((packet) => packet.kind === 'start').length
    const deniedSid = randomUUID()
    const fromDenied = two.out.length
    two.send({
      kind: 'start',
      sid: deniedSid,
      agent: 'pi',
      model: relay.wire,
      workspace: '/project',
      nativeControls: true,
      fullAccess: false
    })
    const refused = await two.event(deniedSid, fromDenied, '等待拒绝新中转会话')
    assert.equal(refused.event.type, 'closed')
    assert.ok(typeof refused.event.text === 'string' && refused.event.text.length > 0)
    assert.equal(relay.sent.filter((packet) => packet.kind === 'start').length, starts)
    assert.equal(statusOf(maintenance).sessions, 1)

    // 排空期间拒绝已就绪中转会话的新 prompt，不向上游转发。
    const prompts = relay.sent.filter((packet) => packet.kind === 'prompt').length
    const fromPrompt = one.out.length
    one.send({ kind: 'prompt', sid, turn: randomUUID(), text: '应被拒绝' })
    const rejected = await until(
      () =>
        one.out
          .slice(fromPrompt)
          .find(
            (packet) =>
              packet.sid === sid &&
              packet.kind === 'event' &&
              (packet.event?.type === 'failure' || packet.event?.type === 'closed')
          ),
      '等待拒绝新中转请求'
    )
    assert.ok(typeof rejected.event.text === 'string' && rejected.event.text.length > 0)
    assert.equal(relay.sent.filter((packet) => packet.kind === 'prompt').length, prompts)
    assert.equal(statusOf(maintenance).busy, 0)

    maintenance.cancel()
    assert.equal(statusOf(maintenance).draining, false)
  } finally {
    one.close()
    two.close()
  }
  await until(
    () => statusOf(maintenance).sessions === 0 && statusOf(maintenance).busy === 0,
    '断开后清理中转计数'
  )
})
