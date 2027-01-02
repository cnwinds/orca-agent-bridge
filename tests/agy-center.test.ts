import { test } from 'node:test'
import assert from 'node:assert/strict'
import { modelCatalog, chooseModel, privateEnv } from '../src/antigravity/catalog.ts'
import { AntigravitySession, permission } from '../src/antigravity/session.ts'
import type { CodexEvent } from '../src/core/api.ts'

test('模型目录按实际档位归组，拒绝未知组合', () => {
  const rows = ['demo-1-high', 'demo-1-xhigh', 'demo-1-high', 'demo-1-low', 'plain', 'invalid?'].map(
    (modelId) => ({ modelId, name: modelId })
  )
  const catalog = modelCatalog(rows, 'demo-1-low')
  assert.equal(catalog.data.length, 2)
  assert.equal(catalog.data[0].supportedReasoningEfforts.length, 3)
  assert.equal(chooseModel(catalog, '').id, 'demo-1-low')
  assert.equal(chooseModel(catalog, 'demo-1', 'xhigh').id, 'demo-1-xhigh')
  assert.equal(chooseModel(catalog, 'plain').id, 'plain')
  assert.throws(() => chooseModel(catalog, 'plain', 'low'))
  assert.throws(() => chooseModel(catalog, 'another'))
})
test('只允许正确会话对工作机白名单调用申请单次转发', () => {
  const options = ['allow_always', 'reject_once', 'allow_once'].map((kind) => ({ kind, optionId: kind }))
  const toolCall = { name: 'call_mcp_tool', rawInput: { ServerName: 'bridge', ToolName: 'read_file' } }
  const data = { sessionId: 'a', options, toolCall }
  assert.equal(permission(data, 'a'), 'allow_once')
  assert.equal(permission(data, 'b'), undefined)
  for (const other of [
    { ...toolCall, name: 'run_command' },
    { ...toolCall, rawInput: { ServerName: 'other', ToolName: 'read_file' } },
    { ...toolCall, rawInput: { ServerName: 'bridge', ToolName: 'admin' } }
  ]) {
    assert.equal(permission({ ...data, toolCall: other }, 'a'), 'reject_once')
  }
  assert.equal(permission({ ...data, options: options.slice(0, 1) }, 'a'), undefined)
  const env = privateEnv('test')
  assert.equal(env.USERPROFILE, 'test')
  assert.equal(env.HOME, 'test')
  assert.equal('GEMINI_API_KEY' in env, false)
})

test('Antigravity 按当前会话的所有协议事件计时，超过 30 分钟仍可完成', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events: CodexEvent[] = []
  const fatal: string[] = []
  let prompt = 0
  const agent = new AntigravitySession({
    model: 'plain',
    windows: false,
    fullAccess: false,
    emit: (e) => events.push(e),
    fatal: (message) => fatal.push(message),
    tool: (packet) => {
      t.mock.timers.tick(85_000)
      agent.result({ ...packet, output: 'ok' })
    }
  })
  t.after(() => agent.close())
  // 替代子进程的标准输入输出，仍走实际的 ACP 请求、通知和工具分发。
  Object.assign(agent, {
    session: 'fixture',
    catalog: modelCatalog([{ modelId: 'plain', name: 'plain' }], 'plain'),
    write: (p: { id: number }) => {
      prompt = p.id
    }
  })
  const acp = agent as unknown as {
    packet: (p: object) => void
    invoke: (name: string, args: object) => Promise<string>
  }
  function chunk(text: string, sessionUpdate = 'agent_message_chunk', sessionId = 'fixture') {
    acp.packet({
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } }
    })
  }
  const first = agent.send('开始', undefined, undefined, { responseWait: true }, 'first')
  t.mock.timers.tick(840_000)
  chunk('推理片段', 'agent_thought_chunk')
  t.mock.timers.tick(840_000)
  chunk('答复')
  t.mock.timers.tick(840_000)
  assert.equal(await acp.invoke('list_files', { path: '.' }), 'ok')
  t.mock.timers.tick(840_000)
  acp.packet({ id: prompt, result: { stopReason: 'end_turn' } })
  await first
  assert.deepEqual(
    events.filter((e) => e.type === 'responseWait').map((e) => e.phase),
    ['waiting', 'cleared', 'waiting', 'cleared', 'waiting', 'cleared', 'waiting', 'cleared']
  )
  assert.deepEqual(
    events.filter((e) => e.type !== 'responseWait'),
    [
      { type: 'delta', text: '答复' },
      { type: 'complete', text: '答复' }
    ]
  )
  const next = agent.send('下一轮', undefined, undefined, {}, 'next')
  t.mock.timers.tick(899_999)
  chunk('', 'plan')
  t.mock.timers.tick(899_999)
  chunk('', 'usage_update')
  t.mock.timers.tick(899_999)
  chunk('无关', 'agent_message_chunk', 'other')
  assert.deepEqual(fatal, [])
  t.mock.timers.tick(1)
  await next
  assert.equal(fatal.length, 1)
  assert.match(fatal[0], /15 分钟/)
})
