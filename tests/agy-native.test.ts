import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createAgyServer } from '../src/antigravity/native.ts'
import { cleanCatalog } from '../src/core/models.ts'
import type { NativeTarget } from '../src/native/types.ts'
const workspace = resolve('demo')
const model = 'gemini-helium'
const catalog = cleanCatalog({
  data: [
    {
      model,
      displayName: 'Gemini Helium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map((reasoningEffort) => ({
        reasoningEffort
      })),
      defaultReasoningEffort: 'high'
    },
    { model: 'other' }
  ]
})
const prompt = [{ type: 'text', text: '消息' }]
function fixture(full = false, overrides: Partial<NativeTarget> = {}) {
  const output: {
    result?: Record<string, unknown>
    error?: { message: string }
    method?: string
    params?: { update?: { sessionUpdate?: string } }
    id?: number
  }[] = []
  const calls: unknown[] = []
  const api = createAgyServer(
    {
      workspace,
      model: '',
      agyVersion: '1.6.3',
      fullAccess: false,
      catalog,
      open: async (m) => {
        calls.push(['open', m])
        return { model: m }
      },
      send: async (...args) => {
        calls.push(args)
      },
      cancel: () => calls.push('cancel'),
      stop: () => calls.push('stop'),
      ...overrides
    },
    (packet) => output.push(packet as (typeof output)[number]),
    full
  )
  let id = 0
  function call(method: string, params: Record<string, unknown> = {}) {
    api.receive({ jsonrpc: '2.0', method, id: ++id, params })
    return output.find((p) => p.id === id)
  }
  call('initialize', { protocolVersion: 1 })
  function start(cwd = workspace, extra = {}) {
    const sessionId = call('session/new', { cwd, mcpServers: [], ...extra })?.result?.sessionId
    assert.equal(typeof sessionId, 'string')
    return { sessionId }
  }
  return { api, output, calls, call, start }
}
test('Antigravity 只标记模型名称，保留模型 ID 和推理强度', () => {
  const f = fixture(false, { direct: true })
  const result = f.call('session/new', { cwd: workspace, mcpServers: [] })!.result!
  const choices = result.models as { availableModels: { modelId: string; name: string }[] }
  assert.deepEqual(choices.availableModels[0], {
    modelId: model + ':low',
    name: '🔗 Gemini Helium (low)'
  })
  const menu = result.configOptions as { id: string; options: { value: string; name: string }[] }[]
  assert.deepEqual(menu.find((row) => row.id === 'model')!.options[0], {
    value: model,
    name: '🔗 Gemini Helium'
  })
  f.api.close()
})

test('Antigravity ACP 探测不占授权、不提供中心历史，临时目录不能发消息', () => {
  const { api, calls, call, start } = fixture()
  assert.deepEqual(call('session/list')?.result, { sessions: [] })
  const s = start(resolve('probe'))
  assert.ok(call('session/load', { sessionId: 'elsewhere' })?.error)
  assert.ok(call('session/prompt', { ...s, prompt })?.error)
  assert.ok(call('authenticate', { methodId: 'unknown' })?.error)
  api.close()
  assert.deepEqual(calls, [])
})
test('权限不匹配、额外目录和非文本均在接入前拒绝', () => {
  for (const [full, requested] of [
    [true, false],
    [false, true]
  ]) {
    const { calls, call, start } = fixture(full, { fullAccess: requested })
    assert.ok(call('session/prompt', { ...start(), prompt })?.error)
    assert.deepEqual(calls, [])
  }
  const extra = fixture()
  assert.ok(
    extra.call('session/prompt', {
      ...extra.start(workspace, { additionalDirectories: [resolve('extra')] }),
      prompt
    })?.error
  )
  const { call, start, calls } = fixture()
  const s = start()
  assert.ok(call('session/prompt', { ...s, prompt: [{ type: 'image' }] })?.error)
  assert.ok(call('session/set_mode', { ...s, modeId: 'auto' })?.error)
  assert.deepEqual(calls, [])
})
test('Orca 配置请求绑定当前会话，切换模型后只接受新模型可用的推理强度', async () => {
  const { call, api, calls, start } = fixture()
  const s = start()
  const setOption = (configId: string, value: string) =>
    call('session/set_config_option', { ...s, configId, value })
  assert.ok(setOption('mode', 'default')?.result)
  assert.ok(setOption('mode', 'auto')?.error)
  assert.ok(setOption('effort', 'low')?.result)
  assert.ok(setOption('effort', 'unknown')?.error)
  assert.ok(call('session/prompt', { sessionId: 'other', prompt })?.error)
  call('session/prompt', { ...s, prompt })
  await setImmediate()
  assert.ok(setOption('model', 'other')?.error)
  api.event({ type: 'complete', text: '已完成' })
  assert.ok(setOption('model', 'other')?.result)
  assert.ok(setOption('effort', 'xhigh')?.error)
  call('session/prompt', { ...s, prompt })
  await setImmediate()
  assert.deepEqual(calls, [
    ['open', model],
    ['消息', 'low', model],
    ['消息', undefined, 'other']
  ])
  api.close()
})
test('已锁定模型仍可切换推理强度，纯文本接入不传递 MCP 配置，命令以工具事件收束', async () => {
  const { api, output, call, start, calls } = fixture(true, { model, fullAccess: true })
  const s = start(workspace, { mcpServers: [{ name: 'ignore' }] })
  assert.ok(call('session/set_model', { ...s, modelId: 'other' })?.error)
  assert.deepEqual(call('session/set_model', { ...s, modelId: model + ':xhigh' })?.result, {})
  call('session/prompt', { ...s, prompt })
  await setImmediate()
  assert.deepEqual(calls, [
    ['open', model],
    ['消息', 'xhigh', model]
  ])
  const command = { type: 'command' as const, id: 'tool-1', text: 'Get-Date', cwd: workspace }
  api.event({ ...command, status: 'inProgress' })
  api.event({ ...command, status: 'completed', output: '完成', exitCode: 0 })
  api.event({ type: 'delta', text: '你好' })
  api.event({ type: 'complete', text: '你好' })
  assert.deepEqual(
    output.filter((p) => p.method === 'session/update').map((p) => p.params?.update?.sessionUpdate),
    ['tool_call', 'tool_call_update', 'agent_message_chunk']
  )
  assert.equal(output.at(-1)?.result?.stopReason, 'end_turn')
  call('session/prompt', { ...s, prompt })
  api.receive({ jsonrpc: '2.0', method: 'session/cancel', params: s })
  api.event({ type: 'failure', text: '已取消' })
  assert.equal(output.at(-1)?.result?.stopReason, 'cancelled')
  api.close()
  assert.deepEqual(calls.slice(-2), ['cancel', 'stop'])
})
test('启动期间取消或断开，迟到的就绪结果不能发出消息', async () => {
  for (const cancel of [true, false]) {
    const { api, start, call, calls, output } = fixture()
    const s = start()
    call('session/prompt', { ...s, prompt })
    if (cancel) api.receive({ jsonrpc: '2.0', method: 'session/cancel', params: s })
    else api.close()
    await setImmediate()
    if (cancel) assert.equal(output.at(-1)?.result?.stopReason, 'cancelled')
    api.close()
    assert.deepEqual(calls, [['open', model], 'stop'])
  }
})
