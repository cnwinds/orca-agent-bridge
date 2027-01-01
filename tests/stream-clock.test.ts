import { test, type TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import { CodexSession } from '../src/core/codex.ts'
import { Conversation } from '../src/core/conversation.ts'
import { retryReader } from '../src/core/response-wait.ts'
import type { CodexEvent, StartOptions } from '../src/core/api.ts'
import type { Code } from '../src/core/diagnostics.ts'
import type { Meter } from '../src/core/meter.ts'

const minute = 60_000
const idle = 10 * minute
const step = 12 * 60 * minute
const threadId = 'thread-main'
const turnId = 'turn-main'

type Recorded = { event: CodexEvent; failure?: Code }
type Internals = {
  threadId: string
  rpc: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  notify: (method: string, params: Record<string, unknown>) => void
}

function fixture(t: TestContext, options: Partial<StartOptions> = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events: Recorded[] = []
  // 不启动真实 CLI，只通过正式对象驱动一轮会话。
  const agent = new CodexSession({
    binary: process.execPath,
    cwd: 'D:\\company\\repo',
    workspace: 'D:\\company\\repo',
    env: {},
    environmentId: 'office',
    token: 'test-token',
    endpoint: 'ws://127.0.0.1:12345',
    model: '',
    emit: (event, failure) => events.push({ event, failure }),
    ...options
  })
  t.after(() => agent.close())
  const internals = agent as unknown as Internals
  internals.threadId = threadId
  internals.rpc = async (method) => {
    if (method === 'turn/interrupt') return {}
    assert.equal(method, 'turn/start')
    return { turn: { id: turnId } }
  }
  const notify = (method: string, params: Record<string, unknown> = {}) =>
    internals.notify(method, { threadId, turnId, ...params })
  const sendTurn = () => agent.send('任务')
  const closed = () => events.find((record) => record.event.type === 'closed')
  const assertTimeout = () => {
    const record = closed()
    assert.ok(record, JSON.stringify(events.map((item) => item.event)))
    assert.equal(record.failure, 'TIMEOUT')
    const event = record.event
    assert.equal(event.type, 'closed')
    if (event.type !== 'closed') assert.fail(JSON.stringify(event))
    assert.match(event.text, /无响应|超时/)
  }
  return { agent, events, notify, sendTurn, assertTimeout, internals }
}

test('Codex 插话携带原轮次，确认先于回合结算，不能开启第二轮', async (t) => {
  let ready = 0
  const { agent, events, notify, sendTurn, internals } = fixture(t, { onSteerReady: () => ready++ })
  await sendTurn()
  assert.equal(ready, 1)
  let confirms = 0
  let reply!: (value: Record<string, unknown>) => void
  internals.rpc = (method, params) => {
    assert.equal(method, 'turn/steer')
    assert.equal(params.threadId, threadId)
    assert.equal(params.expectedTurnId, turnId)
    assert.deepEqual(params.input, [{ type: 'text', text: '新要求' }])
    return new Promise((resolve) => {
      reply = resolve
    })
  }
  assert.ok(
    agent.steer(
      '新要求',
      [],
      () => confirms++,
      () => assert.fail()
    )
  )
  assert.equal(
    agent.steer(
      '并发',
      [],
      () => assert.fail(),
      () => assert.fail()
    ),
    false
  )
  notify('turn/completed', { turn: { id: turnId, status: 'completed' } })
  assert.equal(events.length, 0)
  reply({ turnId })
  await Promise.resolve()
  assert.equal(confirms, 1)
  assert.equal(events.at(-1)?.event.type, 'complete')
  assert.equal(
    agent.steer(
      '结束',
      [],
      () => assert.fail(),
      () => assert.fail()
    ),
    false
  )
})

test('Codex 收到错轮插话回执时关闭会话，不按新消息重发', async (t) => {
  const { agent, events, sendTurn, internals } = fixture(t)
  await sendTurn()
  internals.rpc = async () => ({ turnId: 'wrong' })
  assert.ok(
    agent.steer(
      '补充',
      [],
      () => assert.fail(),
      () => assert.fail()
    )
  )
  await Promise.resolve()
  assert.equal(events.at(-1)?.failure, 'SESSION_MISMATCH')
})

const compact = { type: 'contextCompaction', id: 'compact-1' }
test('只解析 Codex 响应流重试字段，支持断行、ANSI 和超长错误，不采集原文', () => {
  const reports: unknown[] = []
  const read = retryReader((...args) => reports.push(args))
  const prefix = '2027-01-01T03:00:01.015Z  WARN codex_core::responses_retry: retrying response stream '
  const line = prefix + 'turn_id=turn-main request=Sampling retries=1 max_retries=5 delay=220ms'
  read('invalid ' + line + '\n' + line.replace('Sampling', 'Compact') + '\n')
  read(line.replace('retries=1', 'retries=8') + '\n')
  read(line.replace('retries=1 max_retries=5', 'retries=2') + '\n')
  read(line.replace('retries=1 max_retries=5', '') + '\n')
  read('x'.repeat(1500))
  read(line + '\n')
  read(line.slice(0, 40))
  read(line.slice(40).replace('retries=1', '\x1b[3mretries\x1b[0m=1') + ' error=' + 'x'.repeat(4096))
  read('\r\n' + line.replace('retries=1', 'retries=2') + '\n')
  assert.deepEqual(reports, [
    ['turn-main'],
    ['turn-main', 2],
    ['turn-main'],
    ['turn-main', 1, 5],
    ['turn-main', 2, 5]
  ])
})

test('等待、重试与恢复仅同步给支持的工作机，重试不会延长原超时', async (t) => {
  const { agent, events, notify, assertTimeout } = fixture(t)
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const tick = (ms: number) => {
    now += ms
    t.mock.timers.tick(ms)
  }
  await agent.send('任务', undefined, undefined, { responseWait: true })
  tick(14999)
  assert.equal(events.length, 0)
  tick(1)
  assert.deepEqual(events[0].event, {
    type: 'responseWait',
    phase: 'waiting',
    sequence: 1,
    elapsedSeconds: 15
  })
  notify('error', { turnId: 'outdated', willRetry: true })
  assert.equal(events.length, 1)
  tick(285000)
  notify('error', { willRetry: true, error: { message: 'PRIVATE_MARKER' } })
  notify('error', { willRetry: true })
  assert.deepEqual(events[1].event, {
    type: 'responseWait',
    phase: 'retrying',
    sequence: 2,
    elapsedSeconds: 300
  })
  assert.equal(events.length, 2)
  notify('item/agentMessage/delta', { delta: 'ok' })
  assert.deepEqual(events[2].event, { type: 'responseWait', phase: 'cleared', sequence: 3 })
  tick(idle - 1)
  notify('error', { willRetry: true })
  tick(1)
  assertTimeout()
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_MARKER/)
})

test('Codex 同次重试的两路通知只显示一次，后续无计数时清除旧数字', async (t) => {
  const { agent, notify, events } = fixture(t)
  await agent.send('任务', undefined, undefined, { responseWait: true })
  const internals = agent as unknown as {
    turn: object
    retry(turn: object, attempt: number, max: number): void
  }
  internals.retry(internals.turn, 2, 7)
  notify('error', { willRetry: true, error: { message: 'Reconnecting... 2/7' } })
  assert.equal(events.length, 1)
  notify('error', { willRetry: true, error: { message: 'Reconnecting... 3/7 PRIVATE_MARKER' } })
  assert.equal(events.length, 2)
  const last = events.at(-1)!.event
  assert.ok(last.type === 'responseWait' && last.phase === 'retrying')
  assert.ok(!('attempt' in last || 'maxAttempts' in last))
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_MARKER/)
})

test('执行命令与压缩期间不显示模型等待或重试，结束后重新计时', async (t) => {
  const { agent, events, notify } = fixture(t)
  await agent.send('任务', undefined, undefined, { responseWait: true })
  for (const item of [{ type: 'commandExecution', id: 'cmd' }, compact]) {
    notify('item/started', { item })
    notify('error', { willRetry: true })
    t.mock.timers.tick(minute)
    assert.ok(!events.some(({ event }) => event.type === 'responseWait'))
    notify('item/completed', { item: { ...item, status: 'completed' } })
  }
  t.mock.timers.tick(15000)
  assert.equal(events.at(-1)?.event.type, 'responseWait')
})

test('工作机核对轮次和重试参数，本地计时，恢复、压缩、取消及断线时清除', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const packets: Record<string, unknown>[] = []
  const native: unknown[] = []
  const w = new Conversation(
    {
      agent: 'codex',
      model: 'test',
      chat: true,
      fullAccess: false,
      project: { name: '测试', path: '/project' },
      event: (e) => native.push(e),
      ended() {}
    },
    { binary: '', send: (p) => packets.push(p), backlog: () => 0, changed() {}, closed() {} }
  )
  t.after(() => w.stop())
  const event = (event: Record<string, unknown>, turn = packets.at(-1)?.turn) =>
    w.receive({ kind: 'event', event, turn })
  const wait = {
    type: 'responseWait',
    phase: 'retrying',
    elapsedSeconds: 300,
    attempt: 1,
    maxAttempts: 5,
    sequence: 1,
    raw: 'PRIVATE_MARKER'
  }
  event({ type: 'ready', model: 'test' })
  w.send('任务')
  assert.equal(packets[0].responseWait, 1)
  const first = packets[0].turn
  const state = () => w.view.responseWait
  event(wait, 'wrong')
  event({ ...wait, attempt: 7 })
  event({ ...wait, phase: 'invalid' })
  event({ ...wait, elapsedSeconds: -1 })
  assert.equal(state(), undefined)
  event(wait)
  now += 2000
  t.mock.timers.tick(2000)
  assert.deepEqual(state(), { phase: 'retrying', elapsedSeconds: 302, attempt: 1, maxAttempts: 5 })
  assert.equal(packets.length, 1)
  assert.doesNotMatch(JSON.stringify(native), /PRIVATE_MARKER/)
  event({ type: 'responseWait', phase: 'cleared', sequence: 2 })
  event(wait)
  assert.equal(state(), undefined)
  event({ ...wait, sequence: 3 })
  event({ type: 'compaction', phase: 'started', sequence: 1, timeoutSeconds: 1800 })
  assert.equal(state(), undefined)
  event({ type: 'compaction', phase: 'completed', sequence: 1, timeoutSeconds: 1800 })
  event({ ...wait, sequence: 4 })
  event({ type: 'complete', text: '完成' })
  assert.equal(state(), undefined)
  w.send('任务二')
  event(wait, first)
  assert.equal(state(), undefined)
  event(wait)
  assert.ok(state())
  w.cancel()
  assert.equal(state(), undefined)
  event({ type: 'complete', text: '' })
  w.send('任务三')
  event(wait)
  assert.ok(state())
  w.disconnected()
  assert.equal(state(), undefined)
})
test('压缩有独立上限，重试和重复开始均不能延长，迟到完成不能恢复旧线程', async (t) => {
  const blocked: boolean[] = []
  const { events, notify, sendTurn } = fixture(t, { onResumeBlocked: (b) => blocked.push(b) })
  await sendTurn()
  notify('item/started', { item: compact })
  assert.deepEqual(events[0].event, {
    type: 'compaction',
    phase: 'started',
    sequence: 1,
    timeoutSeconds: 1800
  })
  for (let i = 0; i < 29; i++) {
    t.mock.timers.tick(minute)
    notify('error', { willRetry: true })
    notify('item/started', { item: compact })
    notify('item/completed', { item: { ...compact, id: 'unrelated' } })
    notify('item/agentMessage/delta', { itemId: 'item-message', delta: '进展' })
  }
  assert.equal(events.filter((record) => record.event.type === 'compaction').length, 1)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  t.mock.timers.tick(minute - 1)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  t.mock.timers.tick(1)
  assert.equal(events.at(-1)?.failure, 'CODEX_COMPACTION_TIMEOUT')
  assert.equal(events.at(-1)?.event.type, 'closed')
  notify('item/completed', { item: compact })
  assert.deepEqual(blocked, [true])
})

test('接近 10 分钟进入压缩不会被无进展检测打断，超过 10 分钟完成后恢复普通计时', async (t) => {
  const blocked: boolean[] = []
  const { events, notify, sendTurn, assertTimeout } = fixture(t, {
    onResumeBlocked: (b) => blocked.push(b)
  })
  await sendTurn()
  t.mock.timers.tick(idle - minute)
  notify('item/started', { item: compact })
  assert.deepEqual(events[0].event, {
    type: 'compaction',
    phase: 'started',
    sequence: 1,
    timeoutSeconds: 1800
  })
  t.mock.timers.tick(11 * minute)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  notify('item/completed', { item: compact })
  assert.deepEqual(events.at(-1)?.event, {
    type: 'compaction',
    phase: 'completed',
    sequence: 1,
    timeoutSeconds: 1800
  })
  t.mock.timers.tick(idle - 1)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  t.mock.timers.tick(1)
  assertTimeout()
})

test('压缩期间已在运行的命令保留原命令超时保护', async (t) => {
  const { events, notify, sendTurn, assertTimeout } = fixture(t)
  await sendTurn()
  t.mock.timers.tick(5 * minute)
  notify('item/started', {
    item: {
      id: 'item-command',
      type: 'commandExecution',
      command: 'build',
      cwd: 'D:\\company\\repo',
      status: 'inProgress'
    }
  })
  t.mock.timers.tick(5 * minute)
  notify('item/started', { item: compact })
  t.mock.timers.tick(20 * minute)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  notify('item/completed', { item: compact })
  t.mock.timers.tick(step - 25 * minute - 1)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  t.mock.timers.tick(1)
  assertTimeout()
  const closed = events.find((record) => record.event.type === 'closed')
  if (closed?.event.type === 'closed') assert.match(closed.event.text, /命令执行超时/)
})

test('子任务压缩事件不触发或延长主任务压缩计时', async (t) => {
  const blocked: boolean[] = []
  const { events, notify, sendTurn, assertTimeout } = fixture(t, {
    onResumeBlocked: (b) => blocked.push(b)
  })
  await sendTurn()
  notify('turn/started', {
    threadId: 'thread-child',
    turn: { id: 'turn-child', rootTurnId: turnId }
  })
  const childCompact = { type: 'contextCompaction', id: 'child-compact' }
  notify('item/started', {
    threadId: 'thread-child',
    turnId: 'turn-child',
    item: childCompact
  })
  notify('item/completed', {
    threadId: 'thread-child',
    turnId: 'turn-child',
    item: childCompact
  })
  assert.ok(!events.some((record) => record.event.type === 'compaction'))
  assert.deepEqual(blocked, [])
  t.mock.timers.tick(idle - 1)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  t.mock.timers.tick(1)
  assertTimeout()
})

test('压缩正常完成恢复复用，旧计时器清理，迟到通知不影响新轮', async (t) => {
  const blocked: boolean[] = []
  const { events, notify, sendTurn } = fixture(t, { onResumeBlocked: (b) => blocked.push(b) })
  await sendTurn()
  notify('item/started', { item: compact })
  t.mock.timers.tick(2 * minute)
  notify('item/completed', { item: compact })
  notify('item/completed', { item: compact })
  notify('item/started', { item: compact })
  assert.deepEqual(
    events.map((e) => e.event),
    [
      { type: 'compaction', phase: 'started', sequence: 1, timeoutSeconds: 1800 },
      { type: 'compaction', phase: 'completed', sequence: 1, timeoutSeconds: 1800 }
    ]
  )
  t.mock.timers.tick(2 * minute)
  notify('turn/completed', { turn: { id: turnId, status: 'completed' } })
  t.mock.timers.tick(step)
  assert.equal(events.at(-1)?.event.type, 'complete')
  assert.deepEqual(blocked, [true, false])
})

test('失败或中断的压缩不会误报完成或解除线程保护', async (t) => {
  const blocked: boolean[] = []
  const { events, notify, sendTurn } = fixture(t, { onResumeBlocked: (b) => blocked.push(b) })
  await sendTurn()
  notify('item/started', { item: compact })
  notify('item/completed', { item: { ...compact, status: 'interrupted' } })
  notify('turn/completed', { turn: { id: turnId, status: 'failed' } })
  assert.deepEqual(
    events.map(({ event }) => event.type),
    ['compaction', 'closed']
  )
  assert.deepEqual(blocked, [true])
})

test('压缩中取消时保留脱离标记，不在原连接再次发送', async (t) => {
  const blocked: boolean[] = []
  const { agent, events, notify, sendTurn } = fixture(t, { onResumeBlocked: (b) => blocked.push(b) })
  await sendTurn()
  notify('item/started', { item: compact })
  agent.cancel()
  notify('item/completed', { item: compact })
  notify('turn/completed', { turn: { id: turnId, status: 'interrupted' } })
  assert.deepEqual(blocked, [true])
  assert.equal(events.at(-1)?.failure, 'CANCELLED')
  assert.equal(events.filter((e) => e.event.type === 'compaction').length, 1)
  await assert.rejects(sendTurn(), /建立会话/)
})

test('工作机只显示本轮压缩，本地计时不发包，取消、结算及断线清理状态', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const packets: Record<string, unknown>[] = []
  const phases: string[] = []
  let changes = 0
  const w = new Conversation(
    {
      agent: 'codex',
      model: 'test',
      chat: true,
      fullAccess: false,
      project: { name: '模拟项目', path: '/project' },
      event(e) {
        if (e.type === 'compaction') phases.push(e.phase)
      },
      ended() {}
    },
    {
      binary: '',
      send: (p) => packets.push(p),
      backlog: () => 0,
      changed() {
        changes++
      },
      closed() {}
    }
  )
  t.after(() => w.stop())
  const event = (event: Record<string, unknown>, turn?: unknown) =>
    w.receive({ kind: 'event', event, turn })
  const signal = (turn: unknown, phase = 'started', sequence = 1, timeoutSeconds = 1800) =>
    event({ type: 'compaction', phase, sequence, timeoutSeconds }, turn)
  event({ type: 'ready', model: 'test' })
  w.send('一')
  const first = packets[0].turn
  signal(first, 'started', 1, -8)
  signal(first, 'started', 1, 1801)
  signal(first, 'bad')
  signal('wrong')
  signal(first, 'completed')
  assert.deepEqual(phases, [])
  signal(first)
  now += 2800
  t.mock.timers.tick(2000)
  signal(first)
  signal(first, 'completed', 2)
  assert.deepEqual(w.view.compaction, { elapsedSeconds: 2, timeoutSeconds: 1800 })
  assert.equal(packets.length, 1)
  signal(first, 'completed')
  signal(first)
  assert.equal(w.view.compaction, undefined)
  signal(first, 'started', 2)
  signal(first, 'completed')
  assert.ok(w.view.compaction)
  event({ type: 'complete', text: '' })
  assert.equal(w.view.compaction, undefined)
  w.send('二')
  signal(first, 'started', 3)
  assert.equal(w.view.compaction, undefined)
  const second = packets[1].turn
  signal(second)
  w.cancel()
  signal(second, 'completed')
  signal(second, 'started', 2)
  assert.equal(w.view.compaction, undefined)
  event({ type: 'failure', text: '已取消' })
  w.send('三')
  signal(packets.at(-1)?.turn)
  now += 30 * minute + 5000
  t.mock.timers.tick(1000)
  assert.deepEqual(w.view.compaction, { elapsedSeconds: 1800, timeoutSeconds: 1800 })
  assert.equal(w.view.status, 'busy')
  w.disconnected()
  assert.equal(w.view.compaction, undefined)
  const after = changes
  now += minute
  t.mock.timers.tick(minute)
  assert.equal(changes, after)
  assert.deepEqual(phases, [
    'started',
    'completed',
    'started',
    'aborted',
    'started',
    'aborted',
    'started',
    'aborted'
  ])
})

test('无进展满 10 分钟超时，关闭事件带 TIMEOUT 故障', async (t) => {
  const { agent, events, sendTurn, assertTimeout } = fixture(t)
  await sendTurn()
  t.mock.timers.tick(idle - 1)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  t.mock.timers.tick(1)
  assertTimeout()
  await assert.rejects(agent.send('again'), /建立会话/)
})

test('willRetry 的错误通知不延长无进展计时', async (t) => {
  const { notify, sendTurn, assertTimeout } = fixture(t)
  await sendTurn()
  t.mock.timers.tick(9 * minute)
  notify('error', { willRetry: true, error: {} })
  t.mock.timers.tick(minute)
  assertTimeout()
})

test('重复的用量通知不延长无进展计时', async (t) => {
  const meter: Meter = { usage() {}, beforeStep() {}, quota() {} }
  const { notify, sendTurn, assertTimeout } = fixture(t, { meter })
  await sendTurn()
  const tokenUsage = {
    total: { totalTokens: 120, inputTokens: 80, outputTokens: 40 },
    last: { totalTokens: 120, inputTokens: 80, outputTokens: 40 }
  }
  notify('thread/tokenUsage/updated', { tokenUsage })
  t.mock.timers.tick(9 * minute)
  notify('thread/tokenUsage/updated', { tokenUsage })
  t.mock.timers.tick(minute)
  assertTimeout()
})

test('无关通知不延长无进展计时', async (t) => {
  const { notify, sendTurn, assertTimeout } = fixture(t)
  await sendTurn()
  t.mock.timers.tick(9 * minute)
  notify('turn/plan/updated', { plan: [] })
  t.mock.timers.tick(minute)
  assertTimeout()
})

test('空增量和空白增量不延长无进展计时', async (t) => {
  const { notify, sendTurn, assertTimeout } = fixture(t)
  await sendTurn()
  t.mock.timers.tick(9 * minute)
  notify('item/agentMessage/delta', { itemId: 'item-message', delta: '' })
  t.mock.timers.tick(30_000)
  notify('item/agentMessage/delta', { itemId: 'item-message', delta: '  \n' })
  t.mock.timers.tick(30_000)
  assertTimeout()
})

test('未结束的 reasoning 项不延长无进展计时', async (t) => {
  const { notify, sendTurn, assertTimeout } = fixture(t)
  await sendTurn()
  t.mock.timers.tick(9 * minute)
  notify('item/started', { item: { id: 'item-reason', type: 'reasoning' } })
  t.mock.timers.tick(minute)
  assertTimeout()
})

test('非空正文增量推进无进展计时', async (t) => {
  const { events, notify, sendTurn, assertTimeout } = fixture(t)
  await sendTurn()
  t.mock.timers.tick(9 * minute)
  notify('item/agentMessage/delta', { itemId: 'item-message', delta: '进展' })
  t.mock.timers.tick(9 * minute)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  notify('item/agentMessage/delta', { itemId: 'item-message', delta: '继续' })
  t.mock.timers.tick(9 * minute)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  t.mock.timers.tick(minute)
  assertTimeout()
})

test('真实 commandExecution 可运行至 12 小时上限', async (t) => {
  const { events, notify, sendTurn, assertTimeout } = fixture(t)
  await sendTurn()
  notify('item/started', {
    item: {
      id: 'item-command',
      type: 'commandExecution',
      command: 'build',
      cwd: 'D:\\company\\repo',
      status: 'inProgress'
    }
  })
  t.mock.timers.tick(step - 1)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  t.mock.timers.tick(1)
  assertTimeout()
})

test('真实 commandExecution 完成后恢复 10 分钟无进展计时', async (t) => {
  const { events, notify, sendTurn, assertTimeout } = fixture(t)
  await sendTurn()
  const command = {
    id: 'item-command',
    type: 'commandExecution',
    command: 'build',
    cwd: 'D:\\company\\repo',
    status: 'inProgress'
  }
  notify('item/started', { item: command })
  t.mock.timers.tick(11 * 60 * minute)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  notify('item/completed', {
    item: { ...command, status: 'completed', exitCode: 0 }
  })
  t.mock.timers.tick(idle - 1)
  assert.ok(!events.some((record) => record.event.type === 'closed'))
  t.mock.timers.tick(1)
  assertTimeout()
})
