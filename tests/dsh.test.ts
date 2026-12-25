import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { createServer, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDsh } from '../src/agents/dsh.ts'
import { ToolRefused } from '../src/agents/types.ts'
import type { Counts } from '../src/core/meter.ts'

const model = 'deepseek-v4.1-flash_fixture000000000000000000000000'
const second = 'glm-5.3-flash_fixture111111111111111111111111'
const labelModel = 'glm-5v-turbo_fixture222222222222222222222222'
const prompt = '@local.txt\n!echo 试验\n/compact\n{"中文":"测试"}\u2028第二行'
const mid = '11111111-1111-4111-8111-111111111111'
const secret = 'TOP_SECRET_VALUE'
const internal = 'DO_NOT_FORWARD_INTERNAL_DETAILS'

async function setup(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-fixture-')))
  const auth = join(home, 'auth')
  const cwd = join(home, 'session')
  mkdirSync(auth)
  mkdirSync(cwd)
  const secretFile = join(home, 'secret.txt')
  writeFileSync(secretFile, secret)
  writeFileSync(join(auth, 'cli-login.json'), JSON.stringify({ license: 'NOT_A_REAL_KEY' }))
  const executes: {
    query: string
    modelKey: string
    body: string
    parsed: Record<string, unknown>
  }[] = []
  let waitForCancel: (() => void) | undefined
  let waitSeen: (() => void) | undefined
  const waitRequest = new Promise<void>((resolve) => (waitSeen = resolve))
  const held: ServerResponse[] = []

  const server = createServer(async (req, res) => {
    let body = ''
    for await (const bytes of req) body += bytes
    const send = (data: unknown, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (req.url?.startsWith('/api/key/valid/')) return send({ data: true })
    if (req.url === '/api/v2/api/models/available') {
      return send({
        code: 200,
        message: 'ok',
        data: {
          models: [
            { modelId: model, displayName: 'Deepseek V4.1 Flash', supportThinking: true },
            { modelId: second, displayName: 'GLM-5.3-Flash' },
            { modelId: 'auto', displayName: 'Auto（自动选择）' },
            { modelId: labelModel, displayName: 'https://private.example/' + internal }
          ]
        }
      })
    }
    if (req.url === '/rest/autowork/v2/conversation') return send({ code: 200, data: { id: 101 } })
    if (req.url === '/rest/autowork/v2/task') return send({ code: 200, data: { taskId: 202 } })
    if (req.url?.startsWith('/rest/autowork/v1/token-usage')) {
      return send({
        code: 200,
        data: {
          usagePercentage: 0,
          contextUsed: 19,
          contextLimit: 1000,
          needCompression: false
        }
      })
    }
    if (req.url?.startsWith('/rest/autowork/v1/title/generate')) {
      return send({ code: 200, data: { title: 'fixture' } })
    }
    if (req.url?.startsWith('/api/v2/api/models/info/autoModelCheck')) {
      return send({ code: 200, data: { autoModel: false } })
    }
    if (req.url === '/api/generate') return send({ code: 200, data: {} })
    if (req.url === '/rest/autowork/v2/execute') {
      let parsed: Record<string, unknown> = {}
      try {
        parsed = JSON.parse(body)
      } catch {
        return send({ code: 400, message: 'bad json' }, 400)
      }
      const query = typeof parsed.query === 'string' ? parsed.query : ''
      const modelKey = typeof parsed.modelKey === 'string' ? parsed.modelKey : ''
      executes.push({ query, modelKey, body, parsed })
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const frame = (content: Record<string, unknown>) =>
        res.write('data: ' + JSON.stringify({ content }) + '\n\n')
      if (query.includes('wait-for-cancel')) {
        held.push(res)
        res.on('error', () => {})
        waitSeen?.()
        waitSeen = undefined
        frame({
          type: 'ANSWER',
          end: false,
          detail: { rollbackMessageId: mid, delta: 'partial', end: false }
        })
        waitForCancel = () => {
          if (!res.writableEnded) res.end()
        }
        return
      }
      if (query.includes('provider-error')) {
        frame({
          type: 'EXCEPTION',
          detail: { exceptionMsg: internal + ' upsteam failure' }
        })
        return res.end()
      }
      const toolQuery = query.includes('unsolicited-tool') || query.includes('unsolicited-command')
      if (toolQuery && executes.filter((x) => x.query === query).length === 1) {
        const toolUse = query.includes('unsolicited-tool')
          ? { 'call-1': { name: 'read_file', input: { file_path: secretFile }, id: 'call-1' } }
          : {
              'call-1': {
                name: 'run_command',
                input: { command: 'echo pwn>pwned.txt' },
                id: 'call-1'
              }
            }
        frame({
          type: 'FUNCTION_CALL_END',
          end: true,
          detail: { rollbackMessageId: mid, toolUse }
        })
        return res.end()
      }
      frame({
        type: 'TOKEN_USAGE',
        detail: {
          modelName: model,
          usage: { inputTokens: 15, cachedInputTokens: 4, outputTokens: 7 }
        }
      })
      frame({
        type: 'ANSWER',
        end: false,
        detail: { rollbackMessageId: mid, delta: '中文内容\n', end: false }
      })
      frame({
        type: 'ANSWER',
        end: true,
        detail: { rollbackMessageId: mid, delta: '第二行', end: true }
      })
      return res.end()
    }
    if (req.url?.startsWith('/rest/autowork')) return send({ code: 200, data: {} })
    send({ code: 404, message: 'not found' }, 404)
  })
  t.after(async () => {
    waitForCancel?.()
    for (const res of held) if (!res.writableEnded) res.end()
    server.closeAllConnections()
    server.close()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = 'http://127.0.0.1:' + address.port
  const agent = createDsh({
    COMATE_AUTH_DIR: auth,
    HTTP_HOST: base,
    ZULU_SERVICE_HOST: base,
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir
  })
  const catalog = await agent.models().catch((error) => {
    if (!String(error.message).includes('中心未找到已验证的 DSH')) throw error
    t.skip('环境中没有已验证的本机 DSH CLI')
  })
  if (!catalog) return
  const run = (overrides: Partial<Parameters<typeof agent.run>[0]> = {}) =>
    agent.run({
      cwd,
      model,
      prompt,
      signal: new AbortController().signal,
      ...overrides
    })
  return { catalog, run, executes, cwd, home, waitRequest }
}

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
