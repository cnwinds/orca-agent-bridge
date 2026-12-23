import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { createNativeServer } from '../src/native/server.ts'
import type { NativeTarget } from '../src/native/types.ts'

const cwd = process.cwd()
const full = { sandbox: 'danger-full-access', approvalPolicy: 'never' }
const fullTurn = { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' }
const ask = { sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' }
const askTurn = {
  sandboxPolicy: { type: 'readOnly' },
  approvalPolicy: 'on-request',
  approvalsReviewer: 'user'
}
const input = [{ type: 'text', text: '你好' }]
type Frame = {
  id?: number
  error?: { code: number; message: string }
  result?: { thread?: { id: string; ephemeral: boolean }; turn?: { id: string } }
  method?: string
  params?: {
    turn?: { status: string; id: string }
    item?: { id: string; clientId: string; type: string; text: string; phase?: string }
    delta?: string
    itemId?: string
  }
}
function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { resolve, promise }
}
function fixture(overrides: Partial<NativeTarget> = {}) {
  const out: Frame[] = []
  const count = { opened: 0, cancelled: 0, stopped: 0 }
  const prompts: string[] = []
  const server = createNativeServer(
    {
      workspace: cwd,
      model: '',
      fullAccess: true,
      open: async () => {
        count.opened++
        return { model: 'chosen-at-center' }
      },
      send: async (text) => {
        prompts.push(text)
      },
      cancel: () => {
        count.cancelled++
      },
      stop: () => {
        count.stopped++
      },
      ...overrides
    },
    (p) => out.push(p)
  )
  let seq = 0
  async function call(method: string, params: object = {}) {
    const id = ++seq
    server.receive({ method, id, params })
    await tick()
    const result = out.filter((f) => f.id === id)
    assert.equal(result.length, 1, '需要且只允许一条应答 ' + method)
    return result[0]
  }
  async function open(params: object = { cwd, ...full }) {
    await call('initialize')
    server.receive({ method: 'initialized' })
    const { result } = await call('thread/start', params)
    assert.ok(result?.thread?.ephemeral)
    return result.thread.id
  }
  return { server, count, out, prompts, call, open }
}

test('原生模型留空时采用 Orca 记住的模型，未指定或选择桥默认时由中心决定', async () => {
  for (const chosen of ['gpt-6.3-astra', 'bridge-default', undefined, null]) {
    const forwarded: string[] = []
    const { open, call, prompts, server } = fixture({
      open: async (model) => {
        forwarded.push(model)
        return { model: model || 'chosen-at-center' }
      }
    })
    const threadId = await open({ cwd, ...full, model: chosen })
    assert.deepEqual(forwarded, [chosen === 'gpt-6.3-astra' ? chosen : ''])
    const turn = { threadId, input, ...fullTurn, effort: 'xhigh' }
    assert.ok((await call('turn/start', { ...turn, model: 'other' })).error)
    assert.ok((await call('turn/start', { ...turn, model: chosen })).result?.turn?.id)
    server.event({ type: 'complete', text: '收到' })
    assert.ok(
      (await call('turn/start', { ...turn, model: forwarded[0] || 'chosen-at-center' })).result?.turn?.id
    )
    assert.deepEqual(prompts, ['你好', '你好'])
    server.close()
  }
})

test('自动选择模型时仍校验模型格式、工作区、权限，拒绝原因不回显请求内容', async () => {
  const notices: string[] = []
  const { call, count } = fixture({ rejected: (reason) => notices.push(reason) })
  await call('initialize')
  for (const model of ['--x', 'a'.repeat(97), 'bad private-test', 7, {}]) {
    assert.ok((await call('thread/start', { cwd, ...full, model })).error)
  }
  assert.ok((await call('thread/start', { cwd, ...ask, model: 'gpt-6.3-astra' })).error)
  assert.ok(
    (await call('thread/start', { cwd: join(cwd, 'other'), ...full, model: 'gpt-6.3-astra' })).error
  )
  assert.equal(count.opened, 0)
  assert.match(notices[0], /模型/)
  assert.match(notices.at(-2)!, /Full Access/)
  assert.match(notices.at(-1)!, /目录/)
  assert.doesNotMatch(JSON.stringify(notices), /private-test/)
})

test('原生探测只公开当前模型，不能读取登录、配置环境或启动会话', async () => {
  const { server, count, out, call } = fixture()
  assert.ok((await call('model/list')).error)
  assert.ok((await call('initialize')).result)
  assert.ok((await call('initialize')).error)
  server.receive({ method: 'initialized' })
  assert.deepEqual((await call('account/read')).result, {
    account: null,
    userId: null,
    requiresOpenaiAuth: false
  })
  assert.match(JSON.stringify((await call('model/list')).result), /bridge-default/)
  assert.deepEqual((await call('config/read')).result, {
    config: { model: 'bridge-default', model_provider: 'device-bridge' },
    origins: {},
    layers: []
  })
  for (const method of [
    'thread/resume',
    'thread/fork',
    'account/login/start',
    'command/exec',
    'config/write',
    'skills/extraRoots/set',
    'environment/add'
  ]) {
    assert.ok((await call(method, { token: 'sensitive-test', threadId: 'past' })).error)
  }
  assert.doesNotMatch(JSON.stringify(out), /sensitive-test/)
  server.close()
  assert.deepEqual(count, { opened: 0, cancelled: 0, stopped: 0 })
})

test('原生请求不能更改本机授权范围、模型或执行目录', async () => {
  for (const fullAccess of [false, true]) {
    const { server, count, call, prompts } = fixture({ fullAccess, model: 'specified' })
    const mode = fullAccess ? full : ask
    await call('initialize')
    for (const patch of [
      { cwd: join(cwd, 'other') },
      { cwd: 'relative' },
      { cwd: undefined },
      { model: 'unknown' },
      fullAccess ? ask : full,
      { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
      { runtimeWorkspaceRoots: [cwd] },
      { permissions: 'other' },
      { environments: [] }
    ])
      assert.ok((await call('thread/start', { cwd, ...mode, ...patch })).error)
    if (fullAccess) assert.ok((await call('thread/start', { cwd })).error)
    assert.equal(count.opened, 0)
    const result = (await call('thread/start', { cwd, ...mode, model: 'specified' })).result
    const threadId = result?.thread?.id
    assert.ok(threadId)
    for (const patch of [
      { cwd: join(cwd, 'x') },
      { threadId: 'past' },
      { model: 'other' },
      fullAccess ? askTurn : fullTurn,
      { ...askTurn, sandboxPolicy: { type: 'readOnly', networkAccess: true } },
      { input: [...input, { type: 'localImage', path: 'other' }] },
      { input: [{ type: 'text', text: 'a'.repeat(24001) }] },
      { input: [] },
      { collaborationMode: { mode: 'plan' } }
    ])
      assert.ok(
        (await call('turn/start', { threadId, ...(fullAccess ? fullTurn : askTurn), input, ...patch }))
          .error
      )
    assert.deepEqual(prompts, [])
    server.close()
    assert.equal(count.stopped, 1)
  }
})

test('原生线程接收多轮文本，先回显用户标识再流式输出，完成后拒绝重复发送', async () => {
  const { server, prompts, out, call, open } = fixture()
  const threadId = await open({
    cwd,
    ...full,
    threadSource: 'user',
    model: 'bridge-default',
    config: { 'shell_environment_policy.set.X': 'private-test' }
  })
  const params = {
    threadId,
    input,
    ...fullTurn,
    clientUserMessageId: 'submit-1',
    model: 'chosen-at-center',
    collaborationMode: { mode: 'default' }
  }
  const turnId = (await call('turn/start', params)).result?.turn?.id
  assert.ok(turnId)
  const user = out.find((f) => f.params?.item?.type === 'userMessage')
  assert.equal(user?.params?.item?.clientId, 'submit-1')
  assert.equal(out.at(-3)?.method, 'turn/started')
  assert.ok((await call('turn/start', params)).error)
  server.event({ type: 'delta', text: '分' })
  server.event({ type: 'delta', text: '段' })
  server.event({ type: 'tool', text: '请在侧栏审批' })
  server.event({ type: 'delta', text: '结' })
  server.event({ type: 'complete', text: '结果' })
  const final = out.filter(
    (f) => f.method === 'item/completed' && f.params?.item?.type === 'agentMessage'
  )
  assert.deepEqual(
    final.map((f) => f.params?.item?.text),
    ['分段', '设备桥 · 请在侧栏审批', '结果']
  )
  const deltas = out.filter((f) => f.method === 'item/agentMessage/delta')
  assert.deepEqual(
    deltas.map((f) => f.params?.delta),
    ['分', '段', '结']
  )
  assert.equal(deltas[2].params?.itemId, final[2].params?.item?.id)
  assert.equal(out.at(-1)?.params?.turn?.id, turnId)
  assert.equal(out.at(-1)?.params?.turn?.status, 'completed')
  assert.ok((await call('turn/start', params)).error)
  assert.ok(
    (
      await call('turn/start', {
        ...params,
        clientUserMessageId: 'submit-2',
        input: [...input, ...input]
      })
    ).result
  )
  assert.deepEqual(prompts, ['你好', '你好\n你好'])
  server.event({ type: 'failure', text: '执行中断' })
  assert.equal(out.at(-1)?.params?.turn?.status, 'failed')
  assert.doesNotMatch(JSON.stringify(out), /private-test/)
  server.close()
})

test('逐次审批的原生会话响应取消并等待中心收尾，撤销后不允许再发送', async () => {
  const { server, count, call, open, out, prompts } = fixture({ fullAccess: false })
  const threadId = await open({ cwd, ...ask })
  const params = { threadId, input, ...askTurn }
  const turnId = (await call('turn/start', params)).result?.turn?.id
  assert.ok((await call('turn/interrupt', { threadId, turnId: 'old' })).error)
  assert.equal(count.cancelled, 0)
  for (let i = 0; i < 2; i++) assert.ok((await call('turn/interrupt', { threadId, turnId })).result)
  assert.equal(count.cancelled, 1)
  assert.ok((await call('turn/start', params)).error)
  server.event({ type: 'delta', text: '丢弃内容' })
  server.event({ type: 'failure', text: '本轮已取消。' })
  assert.equal(out.at(-1)?.params?.turn?.status, 'interrupted')
  assert.ok((await call('turn/start', params)).result)
  server.event({ type: 'closed', text: '设备桥授权已撤销' })
  assert.equal(out.at(-2)?.params?.turn?.status, 'failed')
  assert.equal(out.at(-1)?.method, 'thread/closed')
  assert.ok((await call('turn/start', params)).error)
  assert.doesNotMatch(JSON.stringify(out), /丢弃内容/)
  assert.equal(prompts.length, 2)
  server.close()
  assert.equal(count.stopped, 1)
})

test('启动和发送中途断开，迟到的异步应答不能复活会话', async () => {
  const start = pending<{ model: string }>()
  const a = fixture({ open: () => start.promise })
  await a.call('initialize')
  a.server.receive({ id: 10, method: 'thread/start', params: { cwd, ...full } })
  a.server.close()
  start.resolve({ model: 'late' })
  await tick()
  assert.equal(a.count.stopped, 1)
  assert.equal(a.out.length, 1)
  const send = pending<void>()
  const b = fixture({ send: () => send.promise })
  const threadId = await b.open()
  b.server.receive({ id: 11, method: 'turn/start', params: { threadId, input, ...fullTurn } })
  b.server.event({ type: 'closed', text: '连接已断开' })
  send.resolve()
  await tick()
  assert.equal(b.out.filter((f) => f.id === 11).length, 1)
  assert.ok(b.out.find((f) => f.id === 11)?.error)
  assert.ok(!b.out.find((f) => f.method === 'turn/started'))
})

test('发送应答前抵达的同步事件有序交付，断开订阅后停止会话一次', async () => {
  const f = fixture({
    send: async () => {
      f.server.event({ type: 'delta', text: '答' })
      f.server.event({ type: 'complete', text: '答案' })
    }
  })
  const threadId = await f.open()
  f.out.length = 0
  await f.call('turn/start', { threadId, input, ...fullTurn })
  assert.deepEqual(
    f.out.map((p) => p.method ?? 'reply'),
    [
      'reply',
      'turn/started',
      'item/started',
      'item/completed',
      'item/started',
      'item/agentMessage/delta',
      'item/completed',
      'turn/completed'
    ]
  )
  assert.ok((await f.call('thread/unsubscribe', { threadId })).result)
  f.server.close()
  assert.equal(f.count.stopped, 1)
})
