import assert from 'node:assert/strict'
import { isAbsolute } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { cleanCatalog } from '../src/core/models.ts'
import { createPiServer } from '../src/native/pi-server.ts'
import type { NativeTarget } from '../src/native/types.ts'

const model = 'demo/glm-5.3-flash'
const second = 'other/vendor/model'
const catalog = cleanCatalog({
  data: [
    {
      model,
      displayName: 'GLM 5.3 Flash',
      supportedReasoningEfforts: ['off', 'low', 'high', 'xhigh'].map((reasoningEffort) => ({
        reasoningEffort
      })),
      defaultReasoningEffort: 'low'
    },
    { model: second }
  ]
})
function setup(launch: string[] = [], overrides: Partial<NativeTarget> = {}) {
  const calls: unknown[][] = []
  const frames: Record<string, unknown>[] = []
  const target: NativeTarget = {
    workspace: process.cwd(),
    catalog,
    model: '',
    fullAccess: false,
    async open(model, agent) {
      calls.push(['open', model, agent])
      return { model }
    },
    async send(text, effort, model) {
      calls.push(['send', text, effort, model])
    },
    stop() {
      calls.push(['stop'])
    },
    cancel() {
      calls.push(['cancel'])
    },
    ...overrides
  }
  const server = createPiServer(target, (frame) => frames.push(frame), true, launch)
  function rpc(type: string, fields: Record<string, unknown> = {}, success = true) {
    const id = String(frames.length)
    server.receive({ id, type, ...fields })
    const reply = frames.at(-1)!
    assert.equal(reply.id, id)
    assert.equal(reply.type, 'response')
    assert.equal(reply.command, type)
    assert.equal(reply.success, success)
    return reply.data as Record<string, unknown>
  }
  return { server, calls, frames, target, rpc }
}

test('Pi 目录探测只列授权模型，模型档位按 Orca 的 thinkingLevelMap 协议投影', () => {
  const { server, rpc, calls } = setup(['--mode', 'rpc', '--no-tools', '--no-mcp', '--no-session'])
  const state = rpc('get_state')
  assert.equal(state.thinkingLevel, 'low')
  assert.equal(state.isStreaming, false)
  assert.ok(isAbsolute(String(state.sessionFile)))
  const listed = rpc('get_available_models').models
  assert.ok(Array.isArray(listed))
  assert.equal(listed.length, 2)
  assert.deepEqual(state.model, listed[0])
  assert.deepEqual(listed[0], {
    provider: 'demo',
    id: 'glm-5.3-flash',
    name: '🔗 GLM 5.3 Flash',
    input: ['text'],
    reasoning: true,
    thinkingLevelMap: {
      off: 'off',
      minimal: null,
      low: 'low',
      medium: null,
      high: 'high',
      xhigh: 'xhigh',
      max: null
    }
  })
  rpc('prompt', { message: 'never' }, false)
  rpc('set_thinking_level', { level: 'high' }, false)
  server.close()
  assert.deepEqual(calls, [])
})

test('Pi 仅为可见同名模型补供应商，列表、选中状态与实际调用一致', async () => {
  const id = 'glm-5.3-flash'
  const other = 'second/' + id
  const catalog = cleanCatalog({
    data: [
      { model },
      { model: other, displayName: 'GLM 5.3 Flash' },
      { model: 'demo/MiniMax-M4' },
      { model: second },
      { model: 'demo/deepseek-v4.1-flash' }
    ]
  })
  const f = setup([], { catalog })
  const listed = f.rpc('get_available_models').models as { name: string }[]
  assert.deepEqual(
    listed.map((m) => m.name),
    [
      '🔗 GLM 5.3 Flash · demo',
      '🔗 GLM 5.3 Flash · second',
      '🔗 MiniMax M4',
      '🔗 vendor/model',
      '🔗 DeepSeek V4.1 Flash'
    ]
  )
  assert.deepEqual(f.rpc('get_state').model, listed[0])
  assert.deepEqual(f.rpc('set_model', { provider: 'second', modelId: id }), listed[1])
  assert.deepEqual(f.rpc('get_state').model, listed[1])
  f.rpc('prompt', { message: 'hi' })
  await setImmediate()
  assert.deepEqual(f.calls, [
    ['open', other, 'pi'],
    ['send', 'hi', undefined, other]
  ])
  f.server.close()
  const locked = setup([], { catalog, model })
  assert.deepEqual(locked.rpc('get_available_models').models, [
    { ...listed[0], name: '🔗 GLM 5.3 Flash' }
  ])
  assert.equal(catalog.data[0].displayName, model)
  locked.server.close()
})

test('Pi 同一供应商的不同 ID 共用名称时用 ID 区分，不添加重复链接符号', () => {
  const catalog = cleanCatalog({
    data: [
      { model: 'p/fast', displayName: '🔗 Sample' },
      { model: 'p/slow', displayName: 'Sample' }
    ]
  })
  const f = setup([], { catalog })
  const rows = f.rpc('get_available_models').models as { name: string }[]
  assert.deepEqual(
    rows.map((r) => r.name),
    ['🔗 Sample · fast', '🔗 Sample · slow']
  )
  f.server.close()
})

test('Pi 原生协议先读状态再选择模型，首条消息才接入，工具、回复、结算顺序明确', async () => {
  const { server, rpc, calls, frames, target } = setup([
    '--mode',
    'rpc',
    '--extension',
    'ignored',
    '--skill',
    'ignored',
    '--append-system-prompt',
    'ignored'
  ])
  assert.deepEqual(rpc('get_entries'), { entries: [], leafId: null })
  assert.deepEqual(rpc('get_commands'), { commands: [] })
  const { sessionId } = rpc('get_state')
  rpc('get_available_models')
  rpc('set_model', { provider: 'demo', modelId: 'glm-5.3-flash' })
  rpc('set_thinking_level', { level: 'xhigh' })
  assert.equal(rpc('get_state').thinkingLevel, 'xhigh')
  assert.equal(calls.length, 0)
  frames.length = 0
  server.receive({ type: 'prompt', message: 'hi', images: [], streamingBehavior: 'followUp' })
  await setImmediate()
  assert.equal(target.fullAccess, false)
  assert.deepEqual(calls, [
    ['open', model, 'pi'],
    ['send', 'hi', 'xhigh', model]
  ])
  assert.deepEqual(
    frames.map((f) => f.type),
    ['agent_start', 'message_end', 'response']
  )
  assert.deepEqual(frames[2], {
    type: 'response',
    command: 'prompt',
    success: true,
    data: { disposition: 'started' }
  })
  assert.equal(rpc('get_state').isStreaming, true)
  rpc('set_model', { provider: 'other', modelId: 'vendor/model' }, false)
  rpc('prompt', { message: 'repeat' }, false)
  const command = { type: 'command' as const, id: 'x', cwd: '/project', text: 'pwd' }
  server.event({ ...command, status: 'inProgress' })
  server.event({ ...command, status: 'completed', output: '/project' })
  const [start, end] = frames.slice(-2)
  assert.equal(start.type, 'tool_execution_start')
  assert.equal(end.type, 'tool_execution_end')
  assert.equal(start.toolCallId, end.toolCallId)
  assert.deepEqual(end.result, { content: [{ type: 'text', text: '/project' }] })
  server.event({ type: 'delta', text: 'OK' })
  server.event({ type: 'complete', text: 'OK' })
  assert.deepEqual(
    frames.slice(-6).map((f) => f.type),
    ['message_start', 'message_update', 'message_end', 'turn_end', 'agent_end', 'agent_settled']
  )
  assert.equal((frames.at(-4)?.message as { content: string }).content, 'OK')
  assert.equal(rpc('get_state').isStreaming, false)
  assert.equal(rpc('get_session_stats').sessionId, sessionId)
  rpc('set_model', { provider: 'other', modelId: 'vendor/model' })
  assert.equal(rpc('get_state').thinkingLevel, undefined)
  rpc('prompt', { message: '2' })
  await setImmediate()
  assert.deepEqual(calls.at(-1), ['send', '2', undefined, second])
  server.event({ type: 'failure', text: '请求失败' })
  assert.equal((frames.at(-4)?.message as { stopReason: string }).stopReason, 'error')
  server.close()
  server.close()
  assert.deepEqual(calls.slice(3), [['stop']])
})

test('Pi 锁定模型、跨供应商同名、未知强度、图片、历史和工具限制均不得绕开中心权限', () => {
  const { server, rpc, calls } = setup(
    ['--mode', 'rpc', '--provider', 'demo', '--model', 'glm-5.3-flash'],
    { model }
  )
  assert.equal((rpc('get_available_models').models as unknown[]).length, 1)
  rpc('set_model', { provider: 'other', modelId: 'glm-5.3-flash' }, false)
  rpc('set_model', { provider: 'other', modelId: 'vendor/model' }, false)
  rpc('set_thinking_level', { level: 'max' }, false)
  rpc('prompt', { message: 'pic', images: [{ type: 'image', data: 'x' }] }, false)
  rpc('prompt', { message: 'x'.repeat(24001) }, false)
  rpc('bash', { command: 'ignored' }, false)
  rpc('switch_session', { sessionFile: 'ignored' }, false)
  server.close()
  assert.deepEqual(calls, [])
  for (const launch of [
    ['--session', 'ignored'],
    ['--fork', 'ignored'],
    ['--tools', 'bash'],
    ['--no-tools'],
    ['--model', 'unknown'],
    ['--thinking=max'],
    ['--extension', '--no-session']
  ]) {
    const invalid = setup(launch)
    invalid.rpc('get_state', {}, false)
    invalid.rpc('prompt', { message: 'hi' }, false)
    invalid.server.close()
    assert.equal(invalid.calls.length, 0)
  }
})

test('Pi 取消在打开和派发期间都有效，晚到事件不得恢复发送或重复终结', async () => {
  let opened!: (result: { model: string }) => void
  const first = setup([], {
    open: () =>
      new Promise((resolve) => {
        opened = resolve
      })
  })
  first.rpc('prompt', { message: 'hi' })
  first.rpc('abort')
  opened({ model })
  await setImmediate()
  assert.deepEqual(first.calls, [])
  assert.equal(first.frames.at(-1)?.aborted, true)
  first.server.close()

  let sent!: () => void
  const second = setup([], {
    send: () =>
      new Promise((resolve) => {
        sent = resolve
      })
  })
  second.rpc('prompt', { message: 'hi' })
  await setImmediate()
  second.rpc('abort')
  sent()
  await setImmediate()
  second.rpc('abort')
  second.server.event({ type: 'delta', text: 'stale' })
  second.server.event({ type: 'complete', text: 'stale' })
  second.server.event({ type: 'complete', text: '' })
  second.server.close()
  assert.deepEqual(second.calls, [['open', model, 'pi'], ['cancel'], ['stop']])
  assert.equal(second.frames.filter((f) => f.type === 'agent_settled').length, 1)
  assert.equal(second.frames.at(-1)?.aborted, true)
  assert.ok(!JSON.stringify(second.frames).includes('stale'))
})

test('Pi 在其他窗口忙时仍可回读空闲状态，重试必须重新认领中心会话', async () => {
  let attempts = 0
  const { server, rpc, calls, frames } = setup([], {
    async open(model) {
      if (++attempts === 1) throw Error('private-error')
      return { model }
    }
  })
  rpc('prompt', { message: 'first' })
  await setImmediate()
  assert.equal(frames.at(-1)?.type, 'agent_settled')
  assert.equal(rpc('get_state').isStreaming, false)
  assert.ok(!JSON.stringify(frames).includes('private-error'))
  assert.equal(calls.length, 0)
  rpc('prompt', { message: 'retry' })
  await setImmediate()
  assert.equal(attempts, 2)
  assert.deepEqual(calls, [['send', 'retry', 'low', model]])
  server.event({ type: 'closed', text: '会话已结束' })
  assert.equal(frames.at(-1)?.type, 'agent_settled')
  assert.deepEqual(calls.at(-1), ['stop'])
})
