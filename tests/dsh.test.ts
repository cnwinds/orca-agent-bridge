import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ToolRefused } from '../src/agents/types.ts'
import type { Counts } from '../src/core/meter.ts'
import { setup, model, second, labelModel, prompt, secret, internal } from './dsh-fixture.ts'

test(
  '真实 DSH 仅列完整模型，锁定模型与纯文本，隔离中心和项目并回报用量',
  { timeout: 60000 },
  async (t) => {
    const f = await setup(t)
    if (!f) return
    const { catalog, run, executes, cwd, home } = f
    assert.equal(catalog.model, model)
    assert.deepEqual(catalog.data.map((x) => x.model).sort(), [labelModel, model, second].sort())
    assert.equal(catalog.data.find((x) => x.model === model)?.displayName, 'Deepseek V4.1 Flash')
    assert.equal(catalog.data.find((x) => x.model === labelModel)?.displayName, labelModel)
    assert.deepEqual(catalog.data.find((x) => x.model === model)?.supportedReasoningEfforts, [])
    assert.doesNotMatch(JSON.stringify(catalog), /auto|private\.example|DO_NOT_FORWARD|NOT_A_REAL_KEY/)
    assert.equal(executes.length, 0)
    const counts: Counts[] = []
    assert.equal(await run({ usage: (value) => counts.push(value) }), '中文内容\n第二行')
    assert.deepEqual(counts, [{ total: 26, input: 19, output: 7, cached: 4 }])
    assert.equal(executes.length, 1)
    const request = executes[0]
    assert.equal(request.modelKey, model)
    assert.equal(request.query, prompt)
    assert.equal(request.parsed.hasMcp, false)
    assert.equal(
      (request.parsed.agentInfo as { agentName?: string; canInvokeAgents?: boolean }).agentName,
      'Ask'
    )
    assert.equal((request.parsed.agentInfo as { canInvokeAgents?: boolean }).canInvokeAgents, false)
    assert.deepEqual(request.parsed.extendUserQueryInfo, {
      commands: [],
      skills: [],
      subagents: [],
      rules: []
    })
    assert.equal((request.parsed.sysInfo as { workspacePath?: string }).workspacePath, cwd)
    assert.doesNotMatch(request.body, new RegExp(secret))
    assert.deepEqual(readdirSync(cwd), [])
    assert.equal(existsSync(join(home, '.comate')), false)
    assert.equal(existsSync(join(home, '.cot')), false)
    assert.equal(existsSync(join(home, '.comate-engine')), false)
  }
)

test(
  '真实 DSH 拒绝模糊模型、自动模型和错误强度，不把上游错误带回工作机',
  { timeout: 60000 },
  async (t) => {
    const f = await setup(t)
    if (!f) return
    const { run, executes } = f
    await assert.rejects(run({ model: model.slice(0, -1) }), /模型或请求方式/)
    await assert.rejects(run({ model: model + '-missing' }), /模型或请求方式/)
    await assert.rejects(run({ model: 'auto' }), /模型或请求方式/)
    await assert.rejects(run({ model: '--help' }), /模型或请求方式/)
    await assert.rejects(run({ model: second, effort: 'high' }), /模型或请求方式/)
    assert.equal(executes.length, 0)
    await assert.rejects(run({ prompt: 'provider-error' }), /中心 DSH 未完成本次请求/)
    assert.ok(executes.length >= 1)
    try {
      await run({ prompt: 'provider-error' })
      assert.fail('应当失败')
    } catch (error) {
      assert.doesNotMatch(String(error), new RegExp(internal))
      assert.doesNotMatch(String(error), /private\.example|NOT_A_REAL_KEY/)
    }
  }
)

test(
  '真实 DSH 拒绝模型主动要求的文件与命令工具，不读取秘密也不产生副作用',
  { timeout: 90000 },
  async (t) => {
    const f = await setup(t)
    if (!f) return
    const { run, executes, cwd } = f
    await assert.rejects(run({ prompt: 'unsolicited-tool' }), ToolRefused)
    await assert.rejects(run({ prompt: 'unsolicited-command' }), ToolRefused)
    assert.ok(executes.some((x) => x.query === 'unsolicited-tool'))
    assert.ok(executes.some((x) => x.query === 'unsolicited-command'))
    for (const request of executes) assert.doesNotMatch(request.body, new RegExp(secret))
    assert.deepEqual(readdirSync(cwd), [])
    assert.equal(existsSync(join(cwd, 'pwned.txt')), false)
  }
)

test('真实 DSH 支持发送前取消和等待模型期间取消', { timeout: 60000 }, async (t) => {
  const f = await setup(t)
  if (!f) return
  const { run, executes, waitRequest } = f
  await assert.rejects(run({ signal: AbortSignal.abort() }), /取消/)
  assert.equal(executes.length, 0)
  const controller = new AbortController()
  const pending = run({ signal: controller.signal, prompt: 'wait-for-cancel' })
  await waitRequest
  controller.abort()
  await assert.rejects(pending, /取消/)
  assert.equal(executes.filter((x) => x.query === 'wait-for-cancel').length, 1)
})
