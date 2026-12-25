import { test } from 'node:test'
import assert from 'node:assert/strict'
import { modelCatalog, chooseModel, privateEnv } from '../src/antigravity/catalog.ts'
import { permission } from '../src/antigravity/session.ts'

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
