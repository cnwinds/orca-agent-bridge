import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TextSession } from '../src/agents/session.ts'
import { AgentError, isAgentError, type TextAgent } from '../src/agents/types.ts'
import type { CodexEvent } from '../src/core/api.ts'
import type { Trace } from '../src/core/diagnostics.ts'
import type { ModelCatalog } from '../src/core/models.ts'

const catalog: ModelCatalog = {
  data: [
    {
      model: 'test/one',
      displayName: 'One',
      isDefault: true,
      supportedReasoningEfforts: []
    }
  ],
  model: 'test/one'
}

type Run = Parameters<TextAgent['run']>[0]
type Host = Parameters<NonNullable<TextAgent['open']>>[0]

function fixture(run: (input: Run) => string | Promise<string>, open?: TextAgent['open']) {
  const events: CodexEvent[] = []
  const fails: { code: string; details?: unknown }[] = []
  const trace = {
    note: () => {},
    warn: () => {},
    fail: (code: string, details?: unknown) => {
      fails.push({ code, details })
      return { ref: 'ERR-TEST', code }
    }
  } as unknown as Trace
  const session = new TextSession({
    adapter: {
      id: 'test',
      name: 'Test',
      open,
      requiresTools: open ? 2 : undefined,
      models: async () => catalog,
      run: async (input) => run(input)
    },
    catalog,
    tools: open ? 2 : undefined,
    model: 'test/one',
    fullAccess: false,
    windows: false,
    emit: (event) => events.push(event),
    fatal: () => {},
    tool: () => {},
    trace: () => trace
  })
  return { session, events, fails }
}

async function runOnce(reject: unknown, open?: TextAgent['open']) {
  const f = fixture(() => {
    throw reject
  }, open)
  await f.session.start()
  await f.session.send('测试', undefined, undefined, undefined, 'turn')
  f.session.close()
  return f
}

test('适配器固定提示原样展示，模型为空等场景不误导成登录', async () => {
  const f = await runOnce(new AgentError('中心 Pi 的模型或推理强度与所选值不一致，已停止请求。'))
  const event = f.events.at(-1)
  assert.equal(event?.type, 'failure')
  assert.equal(
    event?.type === 'failure' && event.text,
    '中心 Pi 的模型或推理强度与所选值不一致，已停止请求。'
  )
  assert.doesNotMatch(JSON.stringify(event), /请检查登录|中心模型请求失败/)
  assert.ok(f.fails.some((row) => row.code === 'REQUEST_FAILED'))
})

test('适配器按明确错误码记录首因，提示中的超时字样不能改变分类', async () => {
  const changed = await runOnce(new AgentError('配置已变化，与超时无关。', 'PROFILE_CHANGED'))
  assert.equal(changed.fails[0].code, 'PROFILE_CHANGED')
  const timeout = await runOnce(new AgentError('中心命令未及时返回。', 'TIMEOUT'))
  assert.equal(timeout.fails[0].code, 'TIMEOUT')
  assert.deepEqual(timeout.fails[0].details, { stoppedBy: 'timeout' })
})

test('适配器命令失败保留固定提示并记录 REQUEST_FAILED', async () => {
  const message = '中心 Pi 未完成本次请求，请检查登录及模型可用性。'
  const f = await runOnce(new AgentError(message))
  const event = f.events.at(-1)
  assert.equal(event?.type, 'failure')
  assert.equal(event?.type === 'failure' && event.text, message)
  assert.ok(f.fails.some((row) => row.code === 'REQUEST_FAILED'))
})

test('外部原始异常即使包含中文也脱敏，并记录 REQUEST_FAILED', async () => {
  const raw = '上游异常：中文私有内容 sensitive-token-123'
  const f = await runOnce(Error(raw))
  const event = f.events.at(-1)
  assert.equal(event?.type, 'failure')
  const text = event?.type === 'failure' ? event.text : ''
  assert.match(text, /中心模型请求失败/)
  assert.doesNotMatch(text, /上游异常|中文私有内容|sensitive-token-123|登录/)
  assert.ok(f.fails.some((row) => row.code === 'REQUEST_FAILED'))
})

test('原生会话的适配器固定提示与外部异常同样区分处理', async () => {
  const fixed = '中心 Pi 配置已变化，请在中心刷新账号。'
  const open = async (_host: Host): Promise<never> => {
    throw new AgentError(fixed)
  }
  const kept = await runOnce(new AgentError('unused'), open as TextAgent['open'])
  const event = kept.events.at(-1)
  assert.equal(event?.type, 'failure')
  assert.equal(event?.type === 'failure' && event.text, fixed)
  assert.ok(kept.fails.some((row) => row.code === 'REQUEST_FAILED'))

  const raw = '原生外部异常：中文内容 private-detail'
  const openRaw = async (): Promise<never> => {
    throw Error(raw)
  }
  const masked = await runOnce(new AgentError('unused'), openRaw as TextAgent['open'])
  const maskedEvent = masked.events.at(-1)
  assert.equal(maskedEvent?.type, 'failure')
  const text = maskedEvent?.type === 'failure' ? maskedEvent.text : ''
  assert.match(text, /中心模型请求失败/)
  assert.doesNotMatch(text, /原生外部异常|中文内容|private-detail/)
  assert.ok(masked.fails.some((row) => row.code === 'REQUEST_FAILED'))
})

test('成功轮次不受错误处理影响，受信任类型可向外识别', async () => {
  const f = fixture(() => '正常回复')
  await f.session.start()
  await f.session.send('测试', undefined, undefined, undefined, 'turn')
  assert.deepEqual(f.events.at(-1), { type: 'complete', text: '正常回复' })
  assert.deepEqual(f.fails, [])
  f.session.close()

  const error = new AgentError('固定提示')
  assert.ok(error instanceof Error)
  assert.ok(isAgentError(error))
  assert.equal(isAgentError(Error('固定提示')), false)
})
