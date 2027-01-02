import assert from 'node:assert/strict'
import { isAbsolute } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { cleanCatalog } from '../src/core/models.ts'
import type { Windows } from '../src/core/native-catalog.ts'
import { piDirectory } from '../src/native/hosted.ts'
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
function setup(launch: string[] = [], overrides: Partial<NativeTarget> = {}, windows?: Windows) {
  const calls: unknown[][] = []
  const frames: Record<string, unknown>[] = []
  const target: NativeTarget = {
    extended: false,
    catalog,
    find: (name) => catalog.data.find((row) => row.model === name)?.model,
    route: (model) => (model.startsWith('bridge-') ? undefined : { agent: 'pi', model }),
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
  if (windows) {
    const { catalog, find, resolve } = piDirectory(windows)
    Object.assign(target, { catalog, find, route: resolve })
  }
  const server = createPiServer(target, (frame) => frames.push(frame), launch)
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
  const { server, rpc, calls } = setup(
    ['--mode', 'rpc', '--no-tools', '--no-mcp', '--no-session'],
    {},
    { pi: catalog }
  )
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
  const f = setup([], {}, { pi: catalog })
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
  assert.equal(catalog.data[0].displayName, model)
})

test('Pi 同一供应商的不同 ID 共用名称时用 ID 区分，不添加重复链接符号', () => {
  const catalog = cleanCatalog({
    data: [
      { model: 'p/fast', displayName: '🔗 Sample' },
      { model: 'p/slow', displayName: 'Sample' }
    ]
  })
  const f = setup([], {}, { pi: catalog })
  const rows = f.rpc('get_available_models').models as { name: string }[]
  assert.deepEqual(
    rows.map((r) => r.name),
    ['🔗 Sample · fast', '🔗 Sample · slow']
  )
  f.server.close()
})

test('Pi 原生协议先读状态再选择模型，首条消息才接入，工具、回复、结算顺序明确', async () => {
  const { server, rpc, calls, frames } = setup([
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

function streamedText(frames: Record<string, unknown>[]) {
  return frames
    .filter((f) => f.type === 'message_update')
    .map((f) => (f.assistantMessageEvent as { delta: string }).delta)
    .join('')
}

test('Pi 在工具前后把不同进度消息分段，同一条的流式片段连续', async (t) => {
  const { server, rpc, frames } = setup()
  t.after(() => server.close())
  rpc('prompt', { message: 'test' })
  await setImmediate()
  server.event({ type: 'delta', text: '先' })
  server.event({ type: 'delta', text: '检查。' })
  server.event({ type: 'tool', text: '列出文件' })
  server.event({ type: 'delta', text: '正在测试。' })
  const command = { type: 'command' as const, id: 'test', cwd: '/project', text: 'test' }
  server.event({ ...command, status: 'inProgress' })
  server.event({ ...command, status: 'completed', output: 'ok' })
  server.event({ type: 'delta', text: '测试通过。' })
  const stream = streamedText(frames)
  assert.equal(stream, '先检查。\n\n正在测试。\n\n测试通过。')
  server.event({ type: 'complete', text: '先检查。正在测试。测试通过。' })
  assert.equal((frames.at(-4)?.message as { content: string }).content, stream)
})

test('Pi 不重复添加现有空行，保留代码缩进，普通提示不打断句子', async (t) => {
  const { server, rpc, frames } = setup()
  t.after(() => server.close())
  rpc('prompt', { message: 'test' })
  await setImmediate()
  const tool = { type: 'tool' as const, text: '读取文件' }
  server.event(tool)
  server.event({ type: 'delta', text: '先' })
  server.event({ ...tool, notice: true })
  server.event({ type: 'delta', text: '检查。\r\n' })
  server.event(tool)
  server.event(tool)
  server.event({ type: 'delta', text: '\r\n    example()' })
  server.event(tool)
  server.event({ type: 'delta', text: '\n\n完成。' })
  const expected = '先检查。\r\n\r\n    example()\n\n完成。'
  server.event({ type: 'complete', text: expected })
  assert.equal(streamedText(frames), expected)
})

test('Codex 子任务的命令不切断同一条主线程消息，最终回复单独结算', async (t) => {
  const { server, rpc, frames } = setup([], { route: (model) => ({ agent: 'codex', model }) })
  t.after(() => server.close())
  rpc('prompt', { message: 'test' })
  await setImmediate()
  server.event({ type: 'delta', text: '正在' })
  server.event({ type: 'command', id: 'child', cwd: '/project', text: 'pwd', status: 'completed' })
  server.event({ type: 'delta', text: '检查。' })
  server.event({ type: 'delta', text: '\n\n检查完成。' })
  server.event({ type: 'complete', text: '检查完成。' })
  assert.equal(streamedText(frames), '正在检查。\n\n检查完成。')
  assert.equal((frames.at(-4)?.message as { content: string }).content, '检查完成。')
})

test('忙碌时插话等模型确认后在同一轮回显，followUp 留在下一轮', async (t) => {
  const sent: string[][] = []
  const { server, rpc, frames, calls } = setup([], {
    async steer(turn, id, text) {
      sent.push([turn, id, text])
      return true
    }
  })
  t.after(() => server.close())
  rpc('prompt', { message: '原任务' })
  rpc('prompt', { message: '补充一', streamingBehavior: 'steer' })
  await setImmediate()
  assert.equal(sent.length, 0)
  server.event({ type: 'steering', state: 'ready', turn: '一' })
  server.event({ type: 'delta', text: '检查中' })
  rpc('steer', { message: '补充二' })
  rpc('follow_up', { message: '新任务' })
  await setImmediate()
  const messages = () =>
    frames.filter((f) => f.type === 'message_end').map((f) => (f.message as { content: string }).content)
  assert.deepEqual(messages(), ['原任务'])
  assert.deepEqual(
    sent.map((p) => p[2]),
    ['补充一']
  )
  const accepted = (id: string, turn = '一') =>
    server.event({ type: 'steering', state: 'accepted', turn, id })
  accepted(sent[0][1], '过期')
  accepted('错误编号')
  assert.deepEqual(messages(), ['原任务'])
  accepted(sent[0][1])
  accepted(sent[0][1])
  await setImmediate()
  assert.deepEqual(messages(), ['原任务', '检查中', '补充一'])
  assert.deepEqual(
    sent.map((p) => p[2]),
    ['补充一', '补充二']
  )
  accepted(sent[1][1])
  assert.equal(rpc('get_state').pendingMessageCount, 1)
  assert.ok(!frames.some((f) => f.type === 'turn_end'))
  server.event({ type: 'complete', text: '已调整' })
  await setImmediate()
  assert.deepEqual(messages(), ['原任务', '检查中', '补充一', '补充二', '已调整', '新任务'])
  assert.deepEqual(
    calls.filter((c) => c[0] === 'send').map((c) => c[1]),
    ['原任务', '新任务']
  )
  server.event({ type: 'complete', text: '结束' })
  assert.equal(frames.filter((f) => f.type === 'agent_settled').length, 1)
})

test('在途插话不可撤回，清空仅移除尚未提交的消息，停止后迟到的确认不触发续发', async (t) => {
  let pending = ''
  const { server, rpc, calls, frames } = setup([], {
    async steer(_, id) {
      pending = id
      return true
    }
  })
  t.after(() => server.close())
  rpc('prompt', { message: '一' })
  await setImmediate()
  server.event({ type: 'steering', state: 'ready', turn: '一' })
  rpc('steer', { message: '二' })
  rpc('steer', { message: '三' })
  rpc('follow_up', { message: '四' })
  await setImmediate()
  assert.ok(pending)
  assert.deepEqual(rpc('clear_queue'), { steering: ['三'], followUp: ['四'] })
  rpc('abort')
  server.event({ type: 'steering', state: 'accepted', turn: '一', id: pending })
  server.event({ type: 'failure', text: '停止' })
  assert.equal(frames.filter((f) => f.type === 'agent_settled').length, 1)
  assert.equal(calls.filter((c) => c[0] === 'send').length, 1)
})

test('未协商插话能力时沿用旧版队列，按到达次序交付，同一批只结算一次', async (t) => {
  const { server, rpc, calls, frames } = setup()
  const other = setup()
  t.after(() => {
    server.close()
    other.server.close()
  })
  rpc('prompt', { message: '一' })
  server.receive({ type: 'prompt', message: '二', streamingBehavior: 'steer' })
  assert.deepEqual(frames.at(-1), {
    type: 'response',
    command: 'prompt',
    success: true,
    data: { disposition: 'queued' }
  })
  assert.deepEqual(rpc('prompt', { message: '三', streamingBehavior: 'followUp' }), {
    disposition: 'queued'
  })
  assert.equal(rpc('get_state').pendingMessageCount, 2)
  assert.equal(other.rpc('get_state').pendingMessageCount, 0)
  other.rpc('prompt', { message: '并行' })
  rpc('set_model', { provider: 'other', modelId: 'vendor/model' }, false)
  rpc('set_thinking_level', { level: 'high' }, false)
  const users = () =>
    frames
      .filter((f) => f.type === 'message_end')
      .map((f) => f.message as { role: string; content: string })
      .filter((m) => m.role === 'user')
      .map((m) => m.content)
  const sent = () => calls.filter((c) => c[0] === 'send').map((c) => c[1])
  await setImmediate()
  assert.deepEqual(users(), ['一'])
  assert.deepEqual(sent(), ['一'])
  assert.equal(other.calls.at(-1)?.[1], '并行')
  server.event({ type: 'complete', text: 'A' })
  server.event({ type: 'complete', text: '过期' })
  await setImmediate()
  assert.deepEqual(sent(), ['一', '二'])
  assert.deepEqual(users(), ['一', '二'])
  assert.equal(rpc('get_state').pendingMessageCount, 1)
  assert.equal(rpc('get_state').isStreaming, true)
  server.event({ type: 'complete', text: 'B' })
  await setImmediate()
  assert.deepEqual(sent(), ['一', '二', '三'])
  assert.deepEqual(users(), ['一', '二', '三'])
  assert.equal(rpc('get_state').pendingMessageCount, 0)
  assert.equal(frames.filter((f) => f.type === 'agent_settled').length, 0)
  server.event({ type: 'complete', text: 'C' })
  assert.equal(rpc('get_state').isStreaming, false)
  for (const kind of ['agent_start', 'agent_end', 'agent_settled'])
    assert.equal(frames.filter((f) => f.type === kind).length, 1)
  assert.equal(frames.filter((f) => f.type === 'turn_end').length, 3)
  assert.equal(calls.filter((c) => c[0] === 'open').length, 1)
})

test('Pi 排队前校验消息，队列可清空，达到上限后不会挤掉已有消息', async (t) => {
  const { server, rpc, calls } = setup()
  t.after(() => server.close())
  rpc('prompt', { message: '工作中' })
  await setImmediate()
  for (const fields of [
    { message: ' ' },
    { message: 'x'.repeat(24001) },
    { message: 'x', images: [{}] }
  ]) {
    rpc('prompt', { streamingBehavior: 'steer', ...fields }, false)
  }
  rpc('prompt', { message: '拒绝未知策略', streamingBehavior: 'unknown' }, false)
  assert.equal(rpc('get_state').pendingMessageCount, 0)
  rpc('steer', { message: '一' })
  rpc('follow_up', { message: '二' })
  assert.deepEqual(rpc('clear_queue'), { steering: ['一'], followUp: ['二'] })
  const messages = Array.from({ length: 128 }, (_, i) => String(i))
  for (const message of messages) rpc('prompt', { message, streamingBehavior: 'followUp' })
  rpc('prompt', { message: '过量', streamingBehavior: 'steer' }, false)
  assert.deepEqual(rpc('clear_queue'), { steering: [], followUp: messages })
  server.event({ type: 'complete', text: 'ok' })
  await setImmediate()
  assert.equal(calls.length, 2)
})

test('Pi 停止、失败、授权撤销或连接丢失后，不执行队列中的命令', async () => {
  for (const cause of ['abort', 'failure', 'lost', 'closed', 'close'] as const) {
    const { server, rpc, calls, frames } = setup()
    rpc('prompt', { message: '当前' })
    await setImmediate()
    rpc('prompt', { message: '不应执行', streamingBehavior: 'steer' })
    if (cause === 'abort') {
      rpc('abort')
      rpc('prompt', { message: '正在取消', streamingBehavior: 'steer' }, false)
      server.event({ type: 'complete', text: '' })
    } else if (cause === 'close') server.close()
    else server.event({ type: cause, text: '连接中断' })
    await setImmediate()
    if (cause !== 'closed' && cause !== 'close') {
      assert.equal(rpc('get_state').pendingMessageCount, 0)
      assert.equal(rpc('get_state').isStreaming, false)
      assert.equal(frames.filter((f) => f.type === 'agent_settled').length, 1)
      rpc('prompt', { message: '新请求' })
      await setImmediate()
      assert.equal(calls.at(-1)?.[1], '新请求')
    }
    assert.ok(!JSON.stringify(calls).includes('不应执行'))
    server.close()
  }
})

test('跨供应商同名、未知强度、图片、历史和工具限制均不得绕开中心权限', () => {
  const { server, rpc, calls } = setup([
    '--mode',
    'rpc',
    '--provider',
    'demo',
    '--model',
    'glm-5.3-flash'
  ])
  assert.equal((rpc('get_available_models').models as unknown[]).length, 2)
  rpc('set_model', { provider: 'other', modelId: 'glm-5.3-flash' }, false)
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
  let refuse!: (error: Error) => void
  const first = setup([], {
    open: () =>
      new Promise((_, reject) => {
        refuse = reject
      }),
    stop: () => refuse(Error('Pi Chat 已关闭。'))
  })
  first.rpc('prompt', { message: 'hi' })
  // 中心迟迟不答复时也能取消。
  first.rpc('abort')
  await setImmediate()
  assert.deepEqual(first.calls, [])
  assert.equal(first.frames.at(-1)?.aborted, true)
  assert.equal(first.rpc('get_state').isStreaming, false)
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

test('取消没有得到答复时，再次停止结束会话并解除等待，连续点击不算再次停止', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { server, rpc, calls, frames } = setup()
  const settled = () => frames.filter((f) => f.type === 'agent_settled').length
  rpc('prompt', { message: 'hi' })
  await setImmediate()
  rpc('abort')
  t.mock.timers.tick(1000)
  rpc('abort')
  assert.equal(settled(), 0)
  assert.equal(rpc('get_state').isStreaming, true)
  t.mock.timers.tick(1500)
  rpc('abort')
  assert.equal(settled(), 1)
  assert.equal(frames.filter((f) => f.type === 'agent_settled').at(-1)?.aborted, true)
  assert.equal(rpc('get_state').isStreaming, false)
  // 下一条消息接入新的会话。
  rpc('prompt', { message: 'next' })
  await setImmediate()
  server.event({ type: 'complete', text: '好' })
  assert.deepEqual(calls, [
    ['open', model, 'pi'],
    ['send', 'hi', 'low', model],
    ['cancel'],
    ['stop'],
    ['open', model, 'pi'],
    ['send', 'next', 'low', model]
  ])
  assert.equal(settled(), 2)
  server.close()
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

test('升权重开被升级保护拒绝时释放原执行器，不重放消息', async () => {
  const { server, rpc, calls } = setup([], {
    access: () => ({
      id: 'old',
      agent: 'pi',
      revision: 1,
      center: '中心',
      project: '项目',
      scope: 'session',
      fullAccess: false
    }),
    async reopen() {
      throw Error('本机正准备升级，暂不接收新请求。')
    }
  })
  rpc('prompt', { message: 'first' })
  await setImmediate()
  server.event({ type: 'complete', text: '完成' })
  rpc('prompt', { message: 'second' })
  await setImmediate()
  assert.equal(rpc('get_state').isStreaming, false)
  server.close()
  assert.deepEqual(calls, [['open', model, 'pi'], ['send', 'first', 'low', model], ['stop']])
})

test('换到另一个服务时重新接入并带上最近问答，同一服务换模型沿用会话', async () => {
  const efforts = (...ids: string[]) => ids.map((reasoningEffort) => ({ reasoningEffort }))
  const f = setup(
    [],
    {},
    {
      pi: cleanCatalog({ data: [{ model: 'a/one' }, { model: 'a/two' }] }),
      codex: cleanCatalog({
        data: [{ model: 'gpt', supportedReasoningEfforts: efforts('none', 'high', 'ultra') }]
      })
    }
  )
  const listed = f.rpc('get_available_models').models as { provider: string; id: string }[]
  const ask = async (message: string) => {
    f.rpc('prompt', { message })
    await setImmediate()
    f.server.event({ type: 'complete', text: '答复 ' + message })
  }
  await ask('一')
  f.rpc('set_model', { provider: 'a', modelId: 'two' })
  await ask('二')
  f.rpc('set_model', { provider: listed[2].provider, modelId: listed[2].id })
  // 不同服务对最低和最高档的叫法不同，在 Pi 的档位里取含义一致的一项。
  f.rpc('set_thinking_level', { level: 'max' })
  assert.equal(f.rpc('get_state').thinkingLevel, 'max')
  f.rpc('set_thinking_level', { level: 'low' }, false)
  await ask('三')
  f.rpc('set_thinking_level', { level: 'off' })
  await ask('四')
  assert.deepEqual(
    f.calls.map((c) => c[0]),
    ['open', 'send', 'send', 'open', 'send', 'send']
  )
  assert.deepEqual(f.calls[3], ['open', 'gpt', 'codex'])
  assert.match(String(f.calls[4][1]), /一[^]*答复 一[^]*二[^]*答复 二[^]*Current message:\n三$/)
  assert.deepEqual(f.calls[4].slice(2), ['ultra', 'gpt'])
  assert.deepEqual(f.calls[5], ['send', '四', 'none', 'gpt'])
  f.server.close()
})

test('会话意外结束后同一窗口可以继续，补充的上下文不超过单条消息上限', async () => {
  const f = setup()
  f.rpc('prompt', { message: '第一条' })
  await setImmediate()
  f.server.event({ type: 'delta', text: '部分内容' })
  f.server.event({ type: 'lost', text: '中心会话已超时。' })
  assert.equal((f.frames.at(-4)?.message as { errorMessage: string }).errorMessage, '中心会话已超时。')
  assert.equal(f.rpc('get_state').isStreaming, false)
  f.rpc('prompt', { message: '继续' })
  await setImmediate()
  assert.match(String(f.calls.at(-1)![1]), /第一条[^]*部分内容[^]*Current message:\n继续$/)
  f.server.event({ type: 'complete', text: 'x'.repeat(50000) })
  f.server.event({ type: 'lost', text: '' })
  const long = 'y'.repeat(23000)
  f.rpc('prompt', { message: long })
  await setImmediate()
  const sent = String(f.calls.at(-1)![1])
  assert.ok(sent.length <= 24000 && sent.endsWith(long))
  f.server.close()
  assert.deepEqual(
    f.calls.map((c) => c[0]),
    ['open', 'send', 'open', 'send', 'open', 'send', 'stop']
  )
})
