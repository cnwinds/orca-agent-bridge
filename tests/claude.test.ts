import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { createClaude } from '../src/agents/claude.ts'
import type { Counts } from '../src/core/meter.ts'

const prompt = '请只回复纯文本\n第二行 "引号" & %PATH% | <> {json}'
const upstreamSecret = 'SECRET_UPSTREAM_DETAIL_9f2a7c'
const instructionMarker = 'DO_NOT_FORWARD_INSTRUCTION_MARKER'

type Recorded = { model?: string; body: string; parsed: Record<string, unknown> }
type RequestMode = 'ok' | 'error' | 'hold' | 'wrong-model'

function modeOf(body: string): RequestMode {
  if (body.includes('wait-for-cancel')) return 'hold'
  if (body.includes('provider-error')) return 'error'
  if (body.includes('wrong-model-response')) return 'wrong-model'
  return 'ok'
}

function events(model: string, text: string) {
  return [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_fixture',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 12,
            cache_creation_input_tokens: 2,
            cache_read_input_tokens: 3,
            output_tokens: 0
          }
        }
      }
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 7, output_tokens_details: { thinking_tokens: 1 } }
      }
    ],
    ['message_stop', { type: 'message_stop' }]
  ] as const
}

function sendSSE(res: ServerResponse, model: string, text: string) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const [event, data] of events(model, text))
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  res.end()
}

async function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'claude-fixture-')))
  const config = join(root, 'config')
  const parent = join(root, 'project')
  mkdirSync(config, { recursive: true })
  mkdirSync(parent, { recursive: true })
  writeFileSync(join(config, 'CLAUDE.md'), instructionMarker)
  writeFileSync(join(parent, 'CLAUDE.md'), instructionMarker)
  writeFileSync(join(parent, 'AGENTS.md'), instructionMarker)
  const hookMarker = join(root, 'hook-ran')
  writeFileSync(
    join(config, 'settings.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command:
                  process.platform === 'win32'
                    ? 'cmd /c echo ran > "' + hookMarker + '"'
                    : 'sh -c \'echo ran > "' + hookMarker + '"\''
              }
            ]
          }
        ]
      }
    })
  )
  const requests: Recorded[] = []
  const held: ServerResponse[] = []
  const server = createServer(async (req, res) => {
    res.on('error', () => {})
    let body = ''
    for await (const chunk of req) body += chunk
    let parsed: Record<string, unknown> = {}
    try {
      parsed = JSON.parse(body)
    } catch {
      /* 测试服务器只记录请求。 */
    }
    const mode = modeOf(body)
    requests.push({ model: typeof parsed.model === 'string' ? parsed.model : undefined, body, parsed })
    if (mode === 'hold') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      held.push(res)
      return
    }
    if (mode === 'error') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: upstreamSecret + ' ' + root }
        })
      )
      return
    }
    const model = typeof parsed.model === 'string' ? parsed.model : 'claude-opus-5-5'
    if (mode === 'wrong-model') return sendSSE(res, 'claude-other-9-9', '不应接受')
    sendSSE(res, model, '测试成功\n第二行')
  })
  t.after(async () => {
    for (const res of held) res.destroy()
    server.closeAllConnections()
    server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = 'http://127.0.0.1:' + address.port
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    TEMP: root,
    TMP: root,
    PATH: process.env.PATH || process.env.Path || '',
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_API_KEY: 'fixture-key',
    ANTHROPIC_BASE_URL: baseUrl
  }
  const agent = createClaude(env)
  const catalog = await agent.models().catch((error: unknown) => {
    if (String((error as Error)?.message).includes('中心未找到已验证的 Claude Code')) {
      t.skip('环境中没有已验证的 Claude Code 2.1.347')
      return undefined
    }
    throw error
  })
  if (!catalog) return
  const input = (overrides: Partial<Parameters<typeof agent.run>[0]> = {}) => ({
    cwd: realpathSync.native(mkdtempSync(join(parent, 'session-'))),
    model: catalog.model,
    effort: 'high',
    prompt,
    signal: new AbortController().signal,
    ...overrides
  })
  return {
    root,
    config,
    parent,
    env,
    agent,
    catalog,
    requests,
    input,
    hookMarker,
    server,
    baseUrl
  }
}

async function eventually(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return
    await wait(20)
  }
  assert.fail('等待回环测试请求状态变化超时')
}

test('Claude 从真实 CLI 列表读取模型，不内置模型也不发请求', { timeout: 60000 }, async (t) => {
  const f = await setup(t)
  if (!f) return
  const { catalog, requests, root } = f
  assert.equal(requests.length, 0)
  assert.ok(catalog.data.length > 0)
  assert.ok(catalog.data.some((row) => row.model === catalog.model))
  assert.ok(catalog.data.every((row) => row.model && row.displayName && row.displayName.length <= 100))
  assert.ok(catalog.data.some((row) => row.model === 'opus' && row.displayName === 'Opus'))
  const defaultRow = catalog.data.find((row) => row.isDefault)
  assert.ok(defaultRow)
  assert.equal(defaultRow?.model, catalog.model)
  assert.deepEqual(
    defaultRow?.supportedReasoningEfforts.map((item) => item.reasoningEffort),
    ['low', 'medium', 'high', 'xhigh', 'max']
  )
  const serialized = JSON.stringify(catalog)
  assert.doesNotMatch(serialized, /127\.0\.0\.1|fixture-key|SECRET_UPSTREAM|\/api\/|\\Users\\/i)
  assert.ok(!serialized.includes(root))
})

test(
  'Claude 使用临时空目录、标准输入和 JSON 输出，隔离工具、指令、钩子与 MCP，并回报用量',
  { timeout: 60000 },
  async (t) => {
    const f = await setup(t)
    if (!f) return
    const { agent, catalog, requests, input, hookMarker, parent, config } = f
    const counts: Counts[] = []
    const first = input({ effort: 'high', usage: (value) => counts.push(value) })
    assert.equal(await agent.run(first), '测试成功\n第二行')
    assert.deepEqual(counts, [{ total: 24, input: 17, output: 7, cached: 3, write: 2, reasoning: 1 }])
    assert.deepEqual(readdirSync(first.cwd), [])
    assert.equal(existsSync(hookMarker), false)
    assert.equal(requests.length, 1)
    const [call] = requests
    assert.equal(call.model, catalog.model)
    assert.deepEqual(call.parsed.tools, [])
    assert.deepEqual(call.parsed.output_config, { effort: 'high' })
    assert.equal(call.parsed.stream, true)
    assert.equal(
      JSON.stringify(call.parsed.messages).includes(JSON.stringify(prompt).slice(1, -1)),
      true
    )
    assert.equal(call.body.includes(instructionMarker), false)
    assert.equal(call.body.includes('hook-ran'), false)
    assert.equal(call.body.includes('fixture-key'), false)
    assert.equal(call.body.includes('bridge-claude'), false)
    assert.equal(
      existsSync(join(config, 'projects')) && readdirSync(join(config, 'projects')).length > 0,
      false
    )

    // 选择目录中的别名时，请求必须使用该别名解析出的真实模型。
    const second = input({ model: 'sonnet', effort: 'medium' })
    assert.equal(await agent.run(second), '测试成功\n第二行')
    assert.equal(requests.length, 2)
    assert.equal(requests[1].model, 'claude-sonnet-5-5')
    assert.deepEqual(requests[1].parsed.output_config, { effort: 'medium' })
  }
)

test('Claude 拒绝目录外模型、非法参数和未列出的强度，不启动请求', { timeout: 60000 }, async (t) => {
  const f = await setup(t)
  if (!f) return
  const { agent, catalog, requests, input } = f
  await assert.rejects(agent.run(input({ model: 'not-in-catalog' })), /模型或推理强度/)
  await assert.rejects(agent.run(input({ model: `${catalog.model} --effort high` })), /模型或推理强度/)
  await assert.rejects(agent.run(input({ model: '--version' })), /模型或推理强度/)
  await assert.rejects(agent.run(input({ effort: 'ultracode' })), /模型或推理强度/)
  await assert.rejects(agent.run(input({ effort: 'high --x' })), /模型或推理强度/)
  await assert.rejects(agent.run(input({ prompt: '   ' })), /模型或推理强度/)
  const notEmpty = input()
  writeFileSync(join(notEmpty.cwd, 'marker.txt'), 'x')
  await assert.rejects(agent.run(notEmpty), /空临时目录/)
  assert.equal(requests.length, 0)
})

test('Claude 对上游错误固定脱敏，不泄露上游详情、登录或目录', { timeout: 60000 }, async (t) => {
  const f = await setup(t)
  if (!f) return
  const { agent, requests, input, root } = f
  const counts: Counts[] = []
  const error = await agent
    .run(input({ prompt: 'provider-error', usage: (value) => counts.push(value) }))
    .then(
      () => undefined,
      (reason: unknown) => reason as Error
    )
  assert.ok(error)
  assert.match(error!.message, /中心 Claude 未完成本次请求/)
  assert.equal(error!.message.includes(upstreamSecret), false)
  assert.equal(error!.message.includes(root), false)
  assert.equal(error!.message.includes('fixture-key'), false)
  assert.deepEqual(counts, [])
  assert.ok(requests.length >= 1)
})

test('Claude 拒绝 CLI 回报的其他模型，并只回报真实用量', { timeout: 60000 }, async (t) => {
  const fake = [
    'const args = process.argv.slice(2)',
    "if (args.includes('--version')) { console.log('2.1.347 (Claude Code)'); process.exit(0) }",
    "if (args.includes('stream-json')) {",
    "  console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'bridge-claude-models', response: { models: [",
    "    { value: 'default', resolvedModel: 'claude-test-1', displayName: 'Default', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },",
    "    { value: 'test', resolvedModel: 'claude-test-1', displayName: 'Test', supportsEffort: true, supportedEffortLevels: ['low', 'high'] }",
    '  ] } } }))',
    "  process.stdin.resume(); process.stdin.on('end', () => process.exit(0))",
    '  setTimeout(() => process.exit(0), 5000).unref()',
    '} else {',
    "  let input = ''",
    "  process.stdin.setEncoding('utf8')",
    "  process.stdin.on('data', (chunk) => (input += chunk))",
    "  process.stdin.on('end', () => {",
    "    const requested = args[args.indexOf('--model') + 1]",
    "    const model = requested === 'test' ? 'claude-test-1' : requested",
    "    const wrong = input.includes('wrong-model')",
    "    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1,",
    "      modelUsage: { [wrong ? 'claude-other' : model]: {} },",
    '      usage: { input_tokens: 1, output_tokens: 2 }, permission_denials: [] }))',
    '  })',
    '}'
  ].join('\n')
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'claude-fake-')))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6 }))
  const script = join(root, 'claude-fixture.mjs')
  writeFileSync(script, fake)
  const agent = createClaude(
    { ...process.env, HOME: root, USERPROFILE: root, TEMP: root, TMP: root },
    { binary: process.execPath, prefixArgs: [script] }
  )
  const catalog = await agent.models()
  assert.equal(catalog.model, 'claude-test-1')
  assert.deepEqual(
    catalog.data.map((row) => row.model),
    ['claude-test-1', 'test']
  )
  assert.deepEqual(
    catalog.data[0].supportedReasoningEfforts.map((item) => item.reasoningEffort),
    ['low', 'high']
  )
  const counts: Counts[] = []
  const cwd = realpathSync.native(mkdtempSync(join(root, 'session-')))
  assert.equal(
    await agent.run({
      cwd,
      model: 'test',
      effort: 'high',
      prompt: 'ok',
      signal: new AbortController().signal,
      usage: (value) => counts.push(value)
    }),
    'ok'
  )
  assert.deepEqual(counts, [{ total: 3, input: 1, output: 2, cached: 0 }])
  // 另一个窗口刷新目录时，进行中的会话仍按原目录工作。
  const refresh = agent.models()
  assert.equal(
    await agent.run({
      cwd: realpathSync.native(mkdtempSync(join(root, 'session-'))),
      model: 'test',
      prompt: 'ok',
      signal: new AbortController().signal
    }),
    'ok'
  )
  assert.deepEqual(await refresh, catalog)
  const cwd2 = realpathSync.native(mkdtempSync(join(root, 'session-')))
  await assert.rejects(
    agent.run({
      cwd: cwd2,
      model: 'test',
      prompt: 'wrong-model',
      signal: new AbortController().signal
    }),
    /模型或推理强度/
  )
})

test('Claude 在发送前和等待模型期间都能取消', { timeout: 60000 }, async (t) => {
  const f = await setup(t)
  if (!f) return
  const { agent, requests, input } = f
  await assert.rejects(agent.run(input({ signal: AbortSignal.abort() })), /取消/)
  assert.equal(requests.length, 0)
  const controller = new AbortController()
  const pending = assert.rejects(
    agent.run(input({ prompt: 'wait-for-cancel', signal: controller.signal })),
    /取消/
  )
  try {
    await eventually(() => requests.length === 1)
  } finally {
    controller.abort()
  }
  await pending
  await assert.rejects(agent.run(input({ signal: controller.signal })), /取消/)
  assert.equal(requests.length, 1)
})
