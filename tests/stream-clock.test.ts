import { test, type TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import { setImmediate as settle } from 'node:timers/promises'
import { CodexSession } from '../src/core/codex.ts'
import { Conversation } from '../src/core/conversation.ts'
import { retryReader } from '../src/core/response-wait.ts'
import type { CodexEvent, StartOptions } from '../src/core/api.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { Diagnostics, sanitize } from '../src/core/diagnostics.ts'

const minute = 60_000
// 超过以往所有静默上限。
const silence = 31 * minute
const threadId = 'thread-main'
const turnId = 'turn-main'

type Internals = {
  threadId: string
  rpc: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  notify: (method: string, params: Record<string, unknown>) => void
}

function fixture(t: TestContext, options: Partial<StartOptions> = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events: CodexEvent[] = []
  const diagnostics = new Diagnostics(new DiagnosticStore(undefined, sanitize))
  const trace = diagnostics.begin('center', 'stream', { agent: 'codex' })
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
    emit: (event) => events.push(event),
    trace: () => trace,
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
  const finish = (status = 'completed') => notify('turn/completed', { turn: { id: turnId, status } })
  const sendTurn = (responseWait = false) => agent.send('任务', undefined, undefined, { responseWait })
  // 同一会话再发一条，应当正常完成。
  async function again() {
    await sendTurn()
    notify('item/agentMessage/delta', { delta: '继续' })
    finish()
    assert.deepEqual(events.at(-1), { type: 'complete', text: '继续' })
  }
  const codes = async () => (await diagnostics.query({}, [])).rows.map((r) => r.code)
  return { agent, events, notify, finish, sendTurn, again, internals, codes }
}

test('Codex 插话携带原轮次，确认先于回合结算，不能开启第二轮', async (t) => {
  let ready = 0
  const { agent, events, finish, sendTurn, internals } = fixture(t, { onSteerReady: () => ready++ })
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
  finish()
  assert.equal(events.length, 0)
  reply({ turnId })
  await Promise.resolve()
  assert.equal(confirms, 1)
  assert.equal(events.at(-1)?.type, 'complete')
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

test('Codex 插话回执的轮次不符时只记警告，仍算已收到，不按新消息重发', async (t) => {
  const { agent, events, notify, finish, sendTurn, again, internals, codes } = fixture(t)
  const { rpc } = internals
  await sendTurn()
  internals.rpc = async () => ({ turnId: 'wrong' })
  let confirms = 0
  assert.ok(
    agent.steer(
      '补充',
      [],
      () => confirms++,
      () => assert.fail()
    )
  )
  await settle()
  assert.equal(confirms, 1)
  assert.deepEqual(await codes(), ['SESSION_MISMATCH'])
  notify('item/agentMessage/delta', { delta: '完成' })
  finish()
  assert.deepEqual(events.at(-1), { type: 'complete', text: '完成' })
  internals.rpc = rpc
  await again()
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

test('Codex 只采信同轮采样重试和带线程、轮次的成功握手，忽略预连接和异常日志', () => {
  const reports: unknown[] = []
  const read = retryReader(
    (...args) => reports.push(args),
    (...args) => reports.push(['connected', ...args])
  )
  const stamp = '2027-01-01T03:00:01.015Z  '
  const turn = 'turn{otel.name="session_task.turn" thread.id=thread-main turn.id=turn-main model=test}:'
  const handshake =
    'responses_websocket.connect{transport="responses_websocket" api.path="/responses"}: codex_api::endpoint::responses_websocket: successfully connected to Responses WebSocket status=101'
  const retry =
    stamp +
    'WARN ' +
    turn +
    ' codex_core::responses_retry: retrying response stream turn_id=turn-main request=Sampling retries=1 max_retries=5 delay=206ms error_kind="stream"'
  const connected = stamp + 'INFO ' + turn + handshake
  read(retry.replace('turn_id=turn-main', 'turn_id=other') + '\n')
  read(retry.replace('Sampling', 'Compact') + '\n' + retry + '\n')
  read(stamp + 'INFO ' + handshake + '\n')
  read(connected.replace('101', '403') + '\n' + connected + ' PRIVATE_MARKER\n')
  read(connected.slice(0, 45))
  read(connected.slice(45) + '\r\n')
  assert.deepEqual(reports, [
    [turnId, 1, 5],
    ['connected', threadId, turnId]
  ])
})

test('等待、重试与恢复仅同步给支持的工作机，长时间静默只提示一次', async (t) => {
  const { events, notify, finish, sendTurn } = fixture(t)
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const tick = (ms: number) => {
    now += ms
    t.mock.timers.tick(ms)
  }
  await sendTurn(true)
  tick(14999)
  assert.equal(events.length, 0)
  tick(1)
  const wait = { type: 'responseWait', phase: 'waiting', sequence: 1, elapsedSeconds: 15 }
  assert.deepEqual(events, [wait])
  notify('error', { turnId: 'outdated', willRetry: true })
  tick(silence)
  assert.equal(events.length, 1)
  notify('error', { willRetry: true, error: { message: 'PRIVATE_MARKER' } })
  notify('error', { willRetry: true })
  tick(1999)
  assert.deepEqual(events, [wait])
  tick(1)
  assert.deepEqual(events.slice(1), [{ ...wait, phase: 'retrying', sequence: 2, elapsedSeconds: 1877 }])
  notify('item/agentMessage/delta', { delta: 'ok' })
  assert.deepEqual(events[2], { type: 'responseWait', phase: 'cleared', sequence: 3 })
  tick(15000)
  tick(silence)
  assert.deepEqual(events.slice(4), [{ ...wait, sequence: 4 }])
  finish()
  tick(silence)
  assert.deepEqual(events.slice(5), [
    { type: 'responseWait', phase: 'cleared', sequence: 5 },
    { type: 'complete', text: 'ok' }
  ])
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_MARKER/)

  // 旧版工作机不认识等待提示。
  events.length = 0
  await sendTurn()
  tick(silence)
  notify('error', { willRetry: true })
  assert.deepEqual(events, [])
})

test('Codex 同次重试的两路通知只显示一次，后续无计数时清除旧数字', async (t) => {
  const { agent, notify, events, sendTurn } = fixture(t)
  await sendTurn(true)
  const internals = agent as unknown as {
    turn: object
    retry(turn: object, attempt: number, max: number): void
  }
  internals.retry(internals.turn, 2, 7)
  t.mock.timers.tick(1500)
  notify('error', { willRetry: true, error: { message: 'Reconnecting... 2/7' } })
  assert.equal(events.length, 0)
  t.mock.timers.tick(500)
  assert.equal(events.length, 1)
  notify('error', { willRetry: true, error: { message: 'Reconnecting... 3/7 PRIVATE_MARKER' } })
  assert.equal(events.length, 2)
  const last = events.at(-1)!
  assert.ok(last.type === 'responseWait' && last.phase === 'retrying')
  assert.ok(!('attempt' in last || 'maxAttempts' in last))
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_MARKER/)
})

test('短重试只显示正常进展，连续重试从首次信号起等 2 秒，取最新次数', async (t) => {
  const { events, notify, sendTurn, finish } = fixture(t)
  await sendTurn(true)
  const retry = (count: number) =>
    notify('error', { willRetry: true, error: { message: 'Reconnecting... ' + count + '/5' } })
  retry(1)
  t.mock.timers.tick(1999)
  notify('item/agentMessage/delta', { delta: '继续' })
  t.mock.timers.tick(5000)
  assert.deepEqual(events, [{ type: 'delta', text: '继续' }])
  retry(1)
  t.mock.timers.tick(1100)
  retry(2)
  t.mock.timers.tick(899)
  assert.equal(events.length, 1)
  t.mock.timers.tick(1)
  retry(3)
  assert.deepEqual(
    events.slice(1).map((e) => 'attempt' in e && [e.attempt, e.maxAttempts]),
    [
      [2, 5],
      [3, 5]
    ]
  )
  notify('item/started', { item: { type: 'reasoning', id: 'item' } })
  assert.deepEqual(events.at(-1), { type: 'responseWait', phase: 'cleared', sequence: 3 })
  finish()
})

test('重试提示未显示时失败、取消或结束，立即结算且不串到下一轮', async (t) => {
  const { events, notify, sendTurn, agent, finish } = fixture(t)
  for (const status of ['failed', 'interrupted', 'completed']) {
    await sendTurn(true)
    notify('error', { willRetry: true })
    t.mock.timers.tick(1000)
    if (status === 'interrupted') agent.cancel()
    finish(status)
    assert.equal(events.at(-1)?.type, status === 'completed' ? 'complete' : 'failure')
  }
  await sendTurn(true)
  t.mock.timers.tick(3000)
  assert.ok(!events.some((e) => e.type === 'responseWait'))
  finish()
})

test('执行命令与压缩期间不显示模型等待或重试，结束后重新计时', async (t) => {
  const { events, notify, sendTurn } = fixture(t)
  await sendTurn(true)
  for (const item of [{ type: 'commandExecution', id: 'cmd' }, compact]) {
    notify('error', { willRetry: true })
    t.mock.timers.tick(500)
    notify('item/started', { item })
    notify('error', { willRetry: true })
    t.mock.timers.tick(minute)
    assert.ok(!events.some((event) => event.type === 'responseWait'))
    notify('item/completed', { item: { ...item, status: 'completed' } })
  }
  t.mock.timers.tick(15000)
  assert.equal(events.at(-1)?.type, 'responseWait')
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
  event({ type: 'compaction', phase: 'started', sequence: 1 })
  assert.equal(state(), undefined)
  event({ type: 'compaction', phase: 'completed', sequence: 1 })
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

test('压缩的重复通知只显示一次，静默超过半小时仍可完成，迟到通知不影响新轮', async (t) => {
  const { events, notify, finish, sendTurn, internals } = fixture(t)
  await sendTurn()
  for (let i = 0; i < 3; i++) {
    notify('item/started', { item: compact })
    t.mock.timers.tick(silence)
    notify('error', { willRetry: true })
  }
  notify('item/completed', { item: compact })
  notify('item/completed', { item: compact })
  notify('item/started', { item: compact })
  assert.deepEqual(events, [
    { type: 'compaction', phase: 'started', sequence: 1 },
    { type: 'compaction', phase: 'completed', sequence: 1 }
  ])
  t.mock.timers.tick(silence)
  finish()
  assert.equal(events.at(-1)?.type, 'complete')

  events.length = 0
  internals.rpc = async () => ({ turn: { id: 'turn-next' } })
  await sendTurn()
  notify('item/started', { item: compact })
  finish()
  assert.equal(events.length, 0)
  notify('turn/completed', { turn: { id: 'turn-next', status: 'completed' } })
  assert.equal(events.at(-1)?.type, 'complete')
})

test('压缩和命令并行时都结束才恢复等待提示，命令静默半天仍可完成', async (t) => {
  const { events, notify, finish, sendTurn } = fixture(t)
  await sendTurn(true)
  const command = { id: 'cmd', type: 'commandExecution' }
  notify('item/started', { item: command })
  t.mock.timers.tick(13 * 60 * minute)
  notify('item/started', { item: compact })
  t.mock.timers.tick(silence)
  notify('item/completed', { item: compact })
  t.mock.timers.tick(silence)
  assert.deepEqual(
    events.map((e) => e.type),
    ['compaction', 'compaction']
  )
  notify('item/completed', { item: { ...command, status: 'completed', exitCode: 0 } })
  t.mock.timers.tick(15000)
  assert.equal(events.at(-1)?.type, 'responseWait')
  notify('item/agentMessage/delta', { delta: '构建通过' })
  finish()
  assert.deepEqual(events.at(-1), { type: 'complete', text: '构建通过' })
})

test('子任务的压缩不改变主任务状态，主任务结束后子任务静默再久也等它停下', async (t) => {
  const { events, notify, finish, sendTurn, again } = fixture(t)
  await sendTurn()
  const child = { threadId: 'thread-child', turnId: 'turn-child' }
  notify('turn/started', { ...child, turn: { id: child.turnId, rootTurnId: turnId } })
  t.mock.timers.tick(silence)
  notify('item/started', { ...child, item: compact })
  notify('item/completed', { ...child, item: compact })
  notify('item/agentMessage/delta', { delta: '主任务已答复' })
  finish()
  t.mock.timers.tick(silence)
  const settled = () =>
    events.filter((e) => e.type === 'complete' || e.type === 'failure' || e.type === 'closed')
  assert.deepEqual(settled(), [])
  notify('turn/completed', { ...child, turn: { id: child.turnId, status: 'completed' } })
  assert.deepEqual(settled(), [{ type: 'complete', text: '主任务已答复' }])
  assert.ok(!events.some((e) => e.type === 'compaction'))
  await again()
})

test('失败或中断的压缩不会误报完成，只结束本轮，同一会话可继续', async (t) => {
  const { events, notify, finish, sendTurn, again } = fixture(t)
  for (const status of ['interrupted', 'failed']) {
    events.length = 0
    await sendTurn()
    notify('item/started', { item: compact })
    notify('item/completed', { item: { ...compact, status } })
    finish('failed')
    assert.deepEqual(
      events.map((e) => e.type),
      ['compaction', 'failure']
    )
    await again()
  }
})

test('压缩中取消只结束本轮，迟到的压缩通知不再显示，同一会话可继续', async (t) => {
  const { agent, events, notify, finish, sendTurn, again } = fixture(t)
  await sendTurn()
  notify('item/started', { item: compact })
  agent.cancel()
  notify('item/completed', { item: compact })
  finish('interrupted')
  assert.deepEqual(events, [
    { type: 'compaction', phase: 'started', sequence: 1 },
    { type: 'failure', text: '本轮已取消。' }
  ])
  await again()
})

test('中断请求失败时只记警告，以 Codex 之后的结果为准', async (t) => {
  const { agent, events, notify, finish, sendTurn, again, internals, codes } = fixture(t)
  const { rpc } = internals
  internals.rpc = async (method, params) => {
    if (method === 'turn/interrupt') throw Error('busy')
    return rpc(method, params)
  }
  await sendTurn()
  agent.cancel()
  await settle()
  t.mock.timers.tick(silence)
  notify('item/agentMessage/delta', { delta: '迟到' })
  assert.deepEqual(events, [])
  assert.deepEqual(await codes(), ['REQUEST_FAILED'])
  finish()
  assert.deepEqual(events, [{ type: 'failure', text: '本轮已取消。' }])
  await again()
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
  event({ type: 'compaction', phase: 'started', sequence: 1 }, packets.at(-1)?.turn)
  now += 30 * minute + 5000
  t.mock.timers.tick(1000)
  assert.deepEqual(w.view.compaction, { elapsedSeconds: 1805 })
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

test('长时间静默不结束会话，之后的正文和结算照常送达，无关通知不混入', async (t) => {
  const { events, notify, finish, sendTurn, again } = fixture(t)
  await sendTurn()
  for (const [method, params] of [
    ['item/agentMessage/delta', { delta: '进展' }],
    ['item/started', { item: { type: 'reasoning', id: 'thought' } }],
    ['item/agentMessage/delta', { turnId: 'old', delta: '旧轮次' }],
    ['item/agentMessage/delta', { threadId: 'other', delta: '其他线程' }],
    ['turn/completed', { turn: { id: 'old', status: 'completed' } }],
    ['new/protocol/event', {}],
    ['item/agentMessage/delta', { delta: '，完成' }]
  ] as const) {
    t.mock.timers.tick(silence)
    notify(method, params)
  }
  t.mock.timers.tick(silence)
  finish()
  assert.deepEqual(events, [
    { type: 'delta', text: '进展' },
    { type: 'delta', text: '，完成' },
    { type: 'complete', text: '进展，完成' }
  ])
  t.mock.timers.tick(silence)
  await again()
})

test('两次重连相隔半小时以上，仍显示真实次数并正常完成', async (t) => {
  const { events, notify, finish, sendTurn } = fixture(t)
  await sendTurn(true)
  for (const count of [1, 2]) {
    notify('error', { willRetry: true, error: { message: 'Reconnecting... ' + count + '/5' } })
    t.mock.timers.tick(silence)
  }
  assert.deepEqual(
    events.map((e) => e.type === 'responseWait' && 'attempt' in e && [e.attempt, e.maxAttempts]),
    [
      [1, 5],
      [2, 5]
    ]
  )
  notify('item/agentMessage/delta', { delta: '已恢复' })
  finish()
  assert.deepEqual(events.at(-1), { type: 'complete', text: '已恢复' })
})

test('很长的正文完整送达，不因长度中断', async (t) => {
  const { events, notify, finish, sendTurn } = fixture(t)
  await sendTurn()
  const delta = '长'.repeat(300_000)
  for (let i = 0; i < 3; i++) notify('item/agentMessage/delta', { delta })
  finish()
  const last = events.at(-1)!
  assert.ok(last.type === 'complete' && last.text === delta.repeat(3))
})

test('回合启动的应答超过半小时才到，本轮仍正常进行', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events: CodexEvent[] = []
  const session = new CodexSession({
    binary: process.execPath,
    cwd: process.cwd(),
    workspace: process.cwd(),
    env: {},
    token: 'test',
    environmentId: 'test',
    endpoint: 'ws://127.0.0.1:12345',
    model: '',
    emit: (e) => events.push(e)
  })
  t.after(() => session.close())
  let id = 0
  Object.assign(session, {
    threadId,
    write: (p: { id: number }) => {
      id = p.id
    }
  })
  const rpc = session as unknown as { read(line: string): void }
  const send = session.send('任务')
  t.mock.timers.tick(silence)
  rpc.read(JSON.stringify({ id, result: { turn: { id: turnId } } }))
  await send
  t.mock.timers.tick(silence)
  const turn = { id: turnId, status: 'completed' }
  rpc.read(JSON.stringify({ method: 'turn/completed', params: { threadId, turn } }))
  assert.deepEqual(events, [{ type: 'complete', text: '' }])
})
