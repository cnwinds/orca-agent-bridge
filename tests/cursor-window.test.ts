import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { createCursorServer } from '../src/native/cursor-server.ts'
import { cursorDirectory } from '../src/agents/cursor.ts'
import type { NativeTarget } from '../src/native/types.ts'

const workspace = resolve('cursor-demo')
const { catalog } = cursorDirectory(
  ['grok-4.7-medium - Grok 4.7 Medium', 'grok-4.7-high - Grok 4.7 High', 'other - Other'].join('\n')
)
const model = 'grok-4.7'
const prompt = [{ type: 'text', text: '测试' }]
const initialize = {
  protocolVersion: 1,
  clientCapabilities: { _meta: { parameterizedModelPicker: true } }
}
type Option = {
  id: string
  category: string
  currentValue: string
  options: { value: string; name: string }[]
}
type Frame = {
  id?: number
  result?: {
    sessionId?: string
    stopReason?: string
    models?: { name: string; value: string; configOptions: Option[] }[]
    configOptions?: Option[]
  }
  error?: { message: string }
  method?: string
  params?: {
    sessionId: string
    update: { sessionUpdate: string; toolCallId?: string; status?: string; content?: { text?: string } }
  }
}

function fixture(
  overrides: Partial<NativeTarget> = {},
  launch = ['--disable-auto-update', 'acp'],
  launchFull = false
) {
  const output: Frame[] = []
  const calls: unknown[] = []
  const target: NativeTarget = {
    workspace,
    catalog,
    model: '',
    fullAccess: false,
    open: async (id, provider) => {
      calls.push(['open', id, provider])
      return { model: id }
    },
    send: async (...args) => {
      calls.push(args)
    },
    cancel: () => calls.push('cancel'),
    stop: () => calls.push('stop'),
    ...overrides
  }
  const api = createCursorServer(target, (p) => output.push(p as Frame), launchFull, launch)
  let seq = 0
  function call(method: string, params: object = {}) {
    api.receive({ jsonrpc: '2.0', method, params, id: ++seq })
    return output.find((f) => f.id === seq)
  }
  function start(cwd = workspace, extra = {}) {
    assert.ok(call('initialize', initialize)?.result)
    const response = call('session/new', { cwd, mcpServers: [], ...extra })?.result
    const session = { sessionId: response?.sessionId }
    assert.ok(session.sessionId)
    const option = (configId: string, value: string) =>
      call('session/set_config_option', { ...session, configId, value })
    const cancel = () => api.receive({ jsonrpc: '2.0', method: 'session/cancel', params: session })
    const submit = (blocks: unknown = prompt) => call('session/prompt', { ...session, prompt: blocks })
    return { option, session, cancel, submit, menus: response?.configOptions }
  }
  return { api, target, output, calls, call, start }
}

test('Cursor 的 ACP 探测直接列授权模型及各自的推理强度，不创建中心会话', () => {
  const { call, api, calls } = fixture()
  assert.ok(call('cursor/list_available_models')?.error)
  assert.ok(call('initialize', initialize)?.result)
  assert.ok(call('initialize', initialize)?.error)
  const models = call('cursor/list_available_models')?.result?.models
  assert.equal(models?.[0].name, '🔗 Grok 4.7')
  assert.deepEqual(
    models?.map((m) => m.value),
    [model, 'other']
  )
  assert.equal(models?.[0].configOptions[0].category, 'thought_level')
  assert.equal(models?.[0].configOptions[0].currentValue, 'medium')
  assert.deepEqual(
    models?.[0].configOptions[0].options.map((o) => o.value),
    ['medium', 'high']
  )
  assert.deepEqual(models?.[1].configOptions, [])
  assert.ok(call('authenticate', { methodId: 'unknown' })?.error)
  assert.deepEqual(call('session/list')?.result, { sessions: [] })
  api.close()
  assert.deepEqual(calls, [])
  for (const bad of [
    fixture({ catalog: undefined }),
    fixture({ model: 'forbidden' }),
    fixture({}, ['--force', 'acp']),
    fixture({}, ['acp', '--model', 'other'])
  ]) {
    assert.ok(bad.call('initialize', initialize)?.error)
    assert.deepEqual(bad.calls, [])
  }
})

test('临时目录、额外目录、异会话及非文本请求均不可发到中心', () => {
  for (const cwd of [resolve('probe'), 'cursor-demo', '//some/share']) {
    const f = fixture()
    const first = f.start(cwd)
    assert.ok(first.submit()?.error)
    assert.deepEqual(f.calls, [])
    f.api.close()
  }
  const extra = fixture()
  assert.ok(extra.start(workspace, { additionalDirectories: [resolve('elsewhere')] }).submit()?.error)
  assert.deepEqual(extra.calls, [])
  const { call, start, calls, api } = fixture()
  const { submit, session } = start()
  assert.ok(call('session/new', { cwd: workspace })?.error)
  assert.ok(call('session/prompt', { sessionId: 'other', prompt })?.error)
  assert.ok(call('session/load', { ...session, cwd: workspace })?.error)
  assert.ok(call('session/resume', session)?.error)
  for (const blocks of [
    [],
    [{ type: 'image' }],
    [{ type: 'text', text: 'x'.repeat(24001) }],
    [...prompt, { type: 'resource_link' }]
  ]) {
    assert.ok(submit(blocks)?.error)
  }
  api.close()
  assert.deepEqual(calls, [])
})

test('工作机的权限不受启动参数和 ACP 控制，只有选定模型与推理强度传给 Cursor', async () => {
  for (const fullAccess of [false, true]) {
    const { api, call, calls, output, start, target } = fixture({ fullAccess }, ['acp'], !fullAccess)
    const { option, session, submit, menus } = start(workspace, { mcpServers: [{ name: 'ignored' }] })
    assert.equal(menus?.[0].currentValue, model)
    assert.ok(call('session/set_mode', { ...session, modeId: 'full' })?.error)
    assert.ok(option('mode', 'full')?.error)
    assert.equal(target.fullAccess, fullAccess)
    assert.ok(option('model', 'blocked')?.error)
    assert.ok(option('effort', 'low')?.error)
    assert.equal(option('effort', 'high')?.result?.configOptions?.[1].currentValue, 'high')
    assert.deepEqual(calls, [])
    submit([...prompt, ...prompt])
    await tick()
    assert.ok(option('model', 'other')?.error)
    assert.ok(submit()?.error)
    api.event({ type: 'complete', text: '完成' })
    assert.equal(output.at(-1)?.result?.stopReason, 'end_turn')
    assert.equal(option('model', 'other')?.result?.configOptions?.length, 1)
    assert.ok(option('effort', 'medium')?.error)
    submit()
    await tick()
    api.event({ type: 'failure', text: '暂不可用' })
    assert.equal(output.at(-1)?.error?.message, '暂不可用')
    assert.deepEqual(calls, [
      ['open', model, 'cursor'],
      ['测试\n测试', 'high', model],
      ['测试', undefined, 'other']
    ])
    assert.ok(call('session/close', session)?.result)
    api.close()
    assert.equal(calls.at(-1), 'stop')
    assert.equal(calls.length, 4)
  }
})

test('锁定模型只显示授权项，命令卡片按标识更新，正文只发送增量，取消后不再回显', async () => {
  const { api, call, output, calls, start } = fixture({ model })
  const { session, submit, cancel } = start()
  assert.deepEqual(
    call('cursor/list_available_models')?.result?.models?.map((m) => m.value),
    [model]
  )
  assert.ok(call('session/set_model', { ...session, modelId: 'other' })?.error)
  assert.ok(call('session/set_model', { ...session, modelId: model })?.result)
  submit()
  await tick()
  const cmd = { type: 'command' as const, text: 'Get-Date', cwd: workspace, id: 'op' }
  api.event({ ...cmd, status: 'inProgress' })
  api.event({ ...cmd, status: 'completed', exitCode: 0, output: '完成' })
  api.event({ type: 'delta', text: '第一段' })
  api.event({ type: 'complete', text: '第一段第二段' })
  const events = output.filter((p) => p.method === 'session/update').map((p) => p.params!.update)
  assert.deepEqual(
    events.map((e) => e.sessionUpdate),
    ['tool_call', 'tool_call_update', 'agent_message_chunk', 'agent_message_chunk']
  )
  assert.deepEqual(
    events.slice(0, 2).map((e) => [e.toolCallId, e.status]),
    [
      ['op', 'in_progress'],
      ['op', 'completed']
    ]
  )
  assert.deepEqual(
    events.slice(2).map((e) => e.content?.text),
    ['第一段', '第二段']
  )
  submit()
  await tick()
  cancel()
  cancel()
  api.event({ type: 'delta', text: '不能回显' })
  api.event({ type: 'complete', text: '不能回显' })
  assert.equal(output.at(-1)?.result?.stopReason, 'cancelled')
  assert.equal(output.filter((p) => p.method === 'session/update').length, 4)
  api.close()
  assert.deepEqual(calls.slice(-2), ['cancel', 'stop'])
})

test('工作机核对项目期间取消，在发送确认后传递一次取消', async () => {
  let accept!: () => void
  const pending = new Promise<void>((resolve) => {
    accept = resolve
  })
  const { api, start, calls, output } = fixture({ send: () => pending })
  const { submit, cancel } = start()
  submit()
  await tick()
  cancel()
  cancel()
  assert.deepEqual(calls, [['open', model, 'cursor']])
  accept()
  await tick()
  assert.deepEqual(calls, [['open', model, 'cursor'], 'cancel'])
  api.event({ type: 'complete', text: '' })
  assert.equal(output.at(-1)?.result?.stopReason, 'cancelled')
  api.close()
})

test('Cursor 启动中取消、连接中断、中心返回错误模型都不会发出原始消息', async () => {
  for (const mode of ['cancel', 'disconnect', 'wrong']) {
    const f = fixture(mode === 'wrong' ? { open: async () => ({ model: 'unknown' }) } : {})
    const { submit, cancel } = f.start()
    submit()
    if (mode === 'cancel') cancel()
    if (mode === 'disconnect') f.api.close()
    await tick()
    if (mode === 'cancel') assert.equal(f.output.at(-1)?.result?.stopReason, 'cancelled')
    else assert.ok(f.output.at(-1)?.error)
    f.api.close()
    assert.deepEqual(f.calls, mode === 'wrong' ? ['stop'] : [['open', model, 'cursor'], 'stop'])
  }
})
