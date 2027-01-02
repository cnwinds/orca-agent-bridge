import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createClaude } from '../src/agents/claude.ts'
import { LeakGuard, leaked } from '../src/agents/leak.ts'
import { createOpenCode } from '../src/agents/opencode.ts'
import { TextSession } from '../src/agents/session.ts'
import { createTextApi } from '../src/agents/text-api.ts'
import type { TextAgent } from '../src/agents/types.ts'
import type { CodexEvent } from '../src/core/api.ts'
import type { Counts } from '../src/core/meter.ts'

type Args = Record<string, unknown>
type Body = Args & { model: string; messages: Args[]; tools?: Args[] }
type Reply = { text?: string; call?: [string, Args]; hold?: boolean; status?: number; delayMs?: number }
type Tool = Parameters<ConstructorParameters<typeof TextSession>[0]['tool']>[0]
type Respond = (body: Body, i: number) => Reply

const names = ['list_files', 'read_file', 'run_command', 'write_file']
const secret = 'DO_NOT_FORWARD_INTERNAL_DETAILS'
const dsml =
  '<｜DSML｜function_calls>\n<｜DSML｜invoke name="run_command">\n</｜DSML｜invoke>\n</｜DSML｜function_calls>'

function openai(model: string, { text, call }: Reply) {
  const chunk = (delta: object, end = false) => ({
    id: 'local',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    ...(end && { usage: { prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 } }),
    choices: [{ index: 0, delta, finish_reason: end ? (call ? 'tool_calls' : 'stop') : null }]
  })
  const f = call && { name: call[0], arguments: JSON.stringify(call[1]) }
  return [
    ...(text ? [chunk({ role: 'assistant', content: text })] : []),
    ...(f
      ? [
          chunk({
            role: 'assistant',
            tool_calls: [{ index: 0, id: 'call_' + Math.random(), type: 'function', function: f }]
          })
        ]
      : []),
    chunk({}, true)
  ]
}

function anthropic(model: string, { text, call }: Reply) {
  const usage = { input_tokens: 12, output_tokens: 0 }
  const blocks = [
    ...(text
      ? [
          [
            { type: 'text', text: '' },
            { type: 'text_delta', text }
          ]
        ]
      : []),
    ...(call
      ? [
          [
            { type: 'tool_use', id: 'toolu_' + Date.now(), name: 'mcp__bridge__' + call[0], input: {} },
            { type: 'input_json_delta', partial_json: JSON.stringify(call[1]) }
          ]
        ]
      : [])
  ]
  const message = { id: 'msg_fixture', type: 'message', role: 'assistant', model, content: [], usage }
  return [
    { type: 'message_start', message },
    ...blocks.flatMap(([content_block, delta], index) => [
      { type: 'content_block_start', index, content_block },
      { type: 'content_block_delta', index, delta },
      { type: 'content_block_stop', index }
    ]),
    {
      type: 'message_delta',
      delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 7 }
    },
    { type: 'message_stop' }
  ]
}

function converse(
  t: TestContext,
  adapter: TextAgent,
  catalog: Awaited<ReturnType<TextAgent['models']>>,
  model: string
) {
  const events: CodexEvent[] = []
  const calls: Tool[] = []
  const fatal: string[] = []
  const counts: Counts[] = []
  let answer: (data: Tool) => { output: string; error?: boolean } | undefined = (data) => ({
    output: '结果 ' + data.tool
  })
  const session = new TextSession({
    adapter,
    catalog,
    model,
    meter: { usage: (c) => counts.push(c), beforeStep: () => {}, quota: () => {} },
    fullAccess: false,
    windows: true,
    emit: (e) => events.push(e),
    fatal: (e) => fatal.push(e),
    tool: (data) => {
      calls.push(data)
      const result = answer(data)
      if (result) setImmediate(() => session.result({ ...data, ...result }))
    }
  })
  t.after(() => session.close())
  return {
    session,
    events,
    calls,
    fatal,
    counts,
    reply: (next: typeof answer) => {
      answer = next
    }
  }
}

// 真实 CLI 连接回环假模型。不使用任何账号，也不访问外网。
async function cli(t: TestContext, kind: 'claude' | 'opencode', respond: Respond) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), kind + '-native-')))
  const temporary = join(home, 'tmp')
  const config = join(home, 'config', 'opencode')
  mkdirSync(temporary)
  mkdirSync(config, { recursive: true })
  for (const dir of [home, config])
    for (const file of ['CLAUDE.md', 'AGENTS.md']) writeFileSync(join(dir, file), secret)
  const requests: Body[] = []
  const held: ServerResponse[] = []
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const url = req.url ?? ''
    if (!/\/(?:messages(?:\?.*)?|chat\/completions)$/.test(url)) return res.writeHead(404).end()
    const body = JSON.parse(text) as Body
    requests.push(body)
    const reply = respond(body, requests.length - 1)
    if (reply.hold) return void held.push(res)
    if (reply.delayMs) await wait(reply.delayMs)
    if (reply.status) {
      res.writeHead(reply.status, { 'content-type': 'application/json' })
      return res.end(
        JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: secret } })
      )
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const rows: object[] = (kind === 'claude' ? anthropic : openai)(body.model, reply)
    for (const row of rows) {
      if ('type' in row) res.write(`event: ${row.type}\n`)
      res.write('data: ' + JSON.stringify(row) + '\n\n')
    }
    res.end(kind === 'claude' ? '' : 'data: [DONE]\n\n')
  })
  t.after(async () => {
    for (const res of held) res.destroy()
    server.closeAllConnections()
    server.close()
    await wait(500)
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = 'http://127.0.0.1:' + address.port
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir
  }
  const adapter =
    kind === 'claude'
      ? createClaude({
          ...env,
          PATH: process.env.PATH || process.env.Path,
          ComSpec: process.env.ComSpec,
          PATHEXT: process.env.PATHEXT,
          CLAUDE_CONFIG_DIR: home,
          ANTHROPIC_API_KEY: 'fixture-key',
          ANTHROPIC_BASE_URL: url
        })
      : createOpenCode(
          {
            ...env,
            PATH: '',
            XDG_CONFIG_HOME: join(home, 'config'),
            XDG_DATA_HOME: join(home, 'data'),
            XDG_CACHE_HOME: join(home, 'cache'),
            XDG_STATE_HOME: join(home, 'state'),
            OPENCODE_DISABLE_MODELS_FETCH: '1'
          },
          {
            providers: {
              fixture: {
                npm: '@ai-sdk/openai-compatible',
                name: 'Fixture',
                options: { baseURL: url + '/v1', apiKey: 'fixture-key' },
                models: { one: { name: 'One', reasoning: true }, two: { name: 'Two' } }
              }
            }
          }
        )
  const catalog = await adapter.models().catch((e) => {
    if (!String(e.message).includes('中心未找到已验证的')) throw e
    t.skip('环境中没有已验证的 ' + kind)
  })
  if (!catalog) return
  const model = kind === 'claude' ? catalog.model : 'fixture/one'
  const talk = converse(t, adapter, catalog, model)
  await talk.session.start()
  return { ...talk, requests, temporary, model }
}

const flat = (body: Body) => JSON.stringify(body.messages)
const toolNames = (body: Body) =>
  (body.tools ?? [])
    .map((tool) => String((tool.function as Args | undefined)?.name ?? tool.name))
    .map((name) => name.replace(/^(?:mcp__bridge__|bridge_)/, ''))
    .sort()

test('真实 OpenCode 内部处理 503 时，未收到重试事件不猜测次数', { timeout: 90000 }, async (t) => {
  const f = await cli(t, 'opencode', (_, i) => (i === 0 ? { status: 503 } : { text: '完成' }))
  if (!f) return
  await f.session.send('重试测试', undefined, f.model, { responseWait: true }, 'retry')
  assert.equal(f.requests.length, 2)
  assert.ok(!f.events.some((e) => e.type === 'responseWait' && e.phase === 'retrying'))
  assert.deepEqual(f.events.at(-1), { type: 'complete', text: '完成' })
  assert.doesNotMatch(JSON.stringify(f.events), new RegExp(secret))
  assert.equal(f.calls.length, 0)
})

test('真实 Claude Code 上游重试通过系统通知传递，错误详情不进入状态', { timeout: 90000 }, async (t) => {
  const f = await cli(t, 'claude', (_, i) =>
    i === 0 ? { status: 529 } : { text: '完成', delayMs: 2500 }
  )
  if (!f) return
  await f.session.send('重试测试', undefined, f.model, { responseWait: true }, 'retry')
  const states = f.events.filter((e) => e.type === 'responseWait')
  const retry = states.find((e) => e.phase === 'retrying')
  assert.ok(retry && retry.phase === 'retrying')
  assert.equal(retry.attempt, 1)
  assert.ok(retry.maxAttempts && retry.maxAttempts >= retry.attempt)
  assert.equal(f.requests.length, 2)
  assert.equal(states.at(-1)?.phase, 'cleared')
  assert.deepEqual(f.events.at(-1), { type: 'complete', text: '完成' })
  assert.doesNotMatch(JSON.stringify(f.events), new RegExp(secret))
  assert.equal(f.calls.length, 0)
})

for (const kind of ['claude', 'opencode'] as const) {
  // OpenCode 的工具名没有 mcp__ 前缀。
  const name = (tool: string) => (kind === 'claude' ? tool : 'bridge_' + tool)

  test(
    `真实 ${kind} 只使用工作机的四项工具，多轮保留上下文，中心指令不进入请求`,
    { timeout: 90000 },
    async (t) => {
      const f = await cli(t, kind, (body) => {
        const last = JSON.stringify(body.messages.slice(-3))
        if (last.includes('继续')) return { text: '第二轮完成' }
        if (flat(body).includes('结果 run_command')) return { text: '第一轮完成' }
        if (flat(body).includes('结果 read_file'))
          return { call: [name('run_command'), { command: 'Get-Date' }] }
        return { text: '先看文件。', call: [name('read_file'), { path: 'a.txt' }] }
      })
      if (!f) return
      const { session, requests, calls, events, counts, fatal, temporary } = f
      await session.send('检查项目', 'high', f.model, undefined, 'first')
      assert.deepEqual(
        calls.map((c) => [c.turn, c.tool, c.args]),
        [
          ['first', 'read_file', { path: 'a.txt' }],
          ['first', 'run_command', { command: 'Get-Date' }]
        ]
      )
      assert.deepEqual(events.at(-1), { type: 'complete', text: '先看文件。\n\n第一轮完成' })
      assert.ok(counts.length >= 1)
      for (const body of requests) assert.deepEqual(toolNames(body), names)
      await session.send('继续', 'high', f.model, undefined, 'second')
      assert.deepEqual(events.at(-1), { type: 'complete', text: '第二轮完成' })
      assert.match(flat(requests.at(-1)!), /检查项目.*第一轮完成.*继续/)
      assert.doesNotMatch(JSON.stringify(requests), new RegExp(secret))
      assert.deepEqual(fatal, [])
      session.close()
      const left = () =>
        readdirSync(temporary).filter((x) => /^(?:bridge|orca|device|opencode-)/.test(x))
      for (let i = 0; i < 150 && left().length; i++) await wait(100)
      assert.deepEqual(left(), [])
    }
  )

  test(
    `真实 ${kind} 拒绝中心工具，操作被拒绝或取消后仍可继续，上游错误脱敏`,
    { timeout: 90000 },
    async (t) => {
      const f = await cli(t, kind, (body) => {
        const last = JSON.stringify(body.messages.slice(-3))
        if (last.includes('最后一问')) return { text: '正常' }
        if (last.includes('上游错误')) return { status: 400 }
        if (last.includes('等待操作'))
          return { call: [name('run_command'), { command: 'Start-Sleep 60' }] }
        if (last.includes('已拒绝执行')) return { text: '已停止' }
        return { call: [name('write_file'), { path: 'a.txt', content: 'x' }] }
      })
      if (!f) return
      const { session, calls, events, requests, fatal } = f
      let waiting: Tool | undefined
      f.reply((data) => {
        if (data.turn === 'first') return { output: '已拒绝执行。', error: true }
        waiting = data
      })
      await session.send('写文件', undefined, f.model, undefined, 'first')
      assert.deepEqual(events.at(-1), { type: 'complete', text: '已停止' })
      const running = session.send('等待操作', undefined, f.model, undefined, 'second')
      for (let i = 0; i < 1000 && !waiting; i++) await wait(20)
      assert.ok(waiting)
      session.cancel()
      await running
      assert.equal(events.at(-1)?.type, 'complete')
      session.result({ ...waiting, output: 'STALE' })
      await session.send('上游错误', undefined, f.model, undefined, 'third')
      assert.equal(events.at(-1)?.type, 'failure')
      await session.send('最后一问', undefined, f.model, undefined, 'fourth')
      assert.deepEqual(events.at(-1), { type: 'complete', text: '正常' })
      assert.equal(calls.length, 2)
      assert.doesNotMatch(flat(requests.at(-1)!), /STALE/)
      assert.doesNotMatch(JSON.stringify(events), new RegExp(secret))
      assert.deepEqual(fatal, [])
    }
  )
}

for (const id of ['gemini', 'kimi'] as const) {
  test(`${id} 使用厂商函数调用，原样保留签名与思考字段，取消后上下文仍合法`, async (t) => {
    const gemini = id === 'gemini'
    const bodies: Args[] = []
    const replies: Reply[] = [
      { text: '先看。', call: ['read_file', { path: 'a.txt' }] },
      { text: '完成' },
      { call: ['read_file', { path: '../outside' }] },
      { text: '路径无效' },
      { call: ['run_command', { command: 'Start-Sleep 60' }] },
      { text: dsml },
      { text: '正常' }
    ]
    const adapter = createTextApi(
      id,
      { GEMINI_API_KEY: 'fixture-key', MOONSHOT_API_KEY: 'fixture-key' },
      async (_url, _headers, _signal, body) => {
        const { text, call } = replies[bodies.length]
        bodies.push(structuredClone(body!))
        const n = bodies.length
        if (gemini)
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  role: 'model',
                  parts: [
                    { text: '内部思考', thought: true },
                    ...(text ? [{ text }] : []),
                    ...(call
                      ? [{ functionCall: { name: call[0], args: call[1] }, thoughtSignature: 'sig' + n }]
                      : [])
                  ]
                }
              }
            ],
            usageMetadata: {
              promptTokenCount: 5,
              cachedContentTokenCount: 3,
              candidatesTokenCount: 1,
              thoughtsTokenCount: 1,
              totalTokenCount: 7
            }
          }
        return {
          choices: [
            {
              finish_reason: call ? 'tool_calls' : 'stop',
              message: {
                role: 'assistant',
                content: text ?? '',
                reasoning_content: '内部思考' + n,
                ...(call && {
                  tool_calls: [
                    {
                      id: 'call-' + n,
                      type: 'function',
                      function: { name: call[0], arguments: JSON.stringify(call[1]) }
                    }
                  ]
                })
              }
            }
          ],
          usage: {
            prompt_tokens: 5,
            prompt_tokens_details: { cached_tokens: 3 },
            completion_tokens: 2,
            total_tokens: 7
          }
        }
      }
    )
    const catalog = {
      model: 'example',
      data: [
        { model: 'example', displayName: 'Example', isDefault: true, supportedReasoningEfforts: [] }
      ]
    }
    const f = converse(t, adapter, catalog, 'example')
    const { session, events, calls, counts } = f
    await session.start()
    let accepted = 0
    f.reply((data) => {
      assert.equal(
        session.steer('补充要求', [], () => accepted++),
        true
      )
      return { output: '结果 ' + data.tool }
    })
    await session.send('看文件', undefined, undefined, undefined, 'first')
    assert.equal(accepted, 1)
    assert.deepEqual(events.at(-1), { type: 'complete', text: '完成' })
    assert.deepEqual(
      events.filter((e) => e.type === 'delta').map((e) => e.text),
      ['先看。', '完成']
    )
    f.reply((data) => ({ output: '结果 ' + data.tool }))
    assert.deepEqual(
      counts,
      Array(2).fill({ total: 7, input: 5, cached: 3, output: 2, ...(gemini && { reasoning: 1 }) })
    )
    const wire = JSON.stringify(bodies[1])
    assert.match(wire, gemini ? /"thoughtSignature":"sig1"/ : /"reasoning_content":"内部思考1"/)
    assert.match(wire, /结果 read_file/)
    assert.match(wire, /补充要求/)
    assert.doesNotMatch(JSON.stringify(events), /内部思考/)
    assert.doesNotMatch(JSON.stringify(bodies), /maxLength|fixture-key/)
    // 越界路径不会到达工作机，错误交给模型处理。
    await session.send('越界', undefined, undefined, undefined, 'second')
    assert.equal(calls.length, 1)
    assert.match(JSON.stringify(bodies[3]), /project-relative path/)
    let waiting: Tool | undefined
    f.reply((data) => void (waiting = data))
    const running = session.send('等待', undefined, undefined, undefined, 'third')
    for (let i = 0; i < 100 && !waiting; i++) await wait(5)
    assert.ok(waiting)
    session.cancel()
    await running
    // 泄漏的标记只触发一次重试，不会被执行。
    await session.send('继续', undefined, undefined, undefined, 'fourth')
    assert.deepEqual(events.at(-1), { type: 'complete', text: '正常' })
    assert.equal(calls.length, 2)
    const history = (gemini ? bodies[6].contents : bodies[6].messages) as Args[]
    const pending = new Set<unknown>()
    for (const m of history) {
      for (const call of (m.tool_calls ?? []) as Args[]) pending.add(call.id)
      if (m.role === 'tool') assert.ok(pending.delete(m.tool_call_id))
      for (const part of (m.parts ?? []) as Args[]) {
        if (part.functionCall) pending.add('gemini')
        if (part.functionResponse) assert.ok(pending.delete('gemini'))
      }
    }
    assert.equal(pending.size, 0)
    if (gemini) history.forEach((m, i) => assert.equal(m.role, i % 2 ? 'model' : 'user'))
  })
}

test('泄漏识别覆盖常见格式和任意拆分，不误伤代码与普通讲解', () => {
  const bad = [
    dsml,
    '<|tool_calls_section_begin|><|tool_call_begin|>functions.run_command:0',
    '<tool_call>\n{"name": "read_file", "arguments": {"path": "a"}}\n</tool_call>',
    '<function=run_command>\n<parameter=command>dir</parameter>\n</function>',
    '<invoke name="read_file"><parameter name="path">a</parameter></invoke>',
    '[TOOL_CALLS]run_command{"command":"dir"}'
  ]
  for (const text of bad)
    for (let size = 1; size <= 9; size++) {
      const guard = new LeakGuard()
      let out = guard.push('正文\n')
      for (let i = 0; i < text.length; i += size) out += guard.push(text.slice(i, i + size))
      const end = guard.end()
      assert.deepEqual([out, end], ['正文\n', { rest: '', leaked: true }], text)
    }
  assert.ok(leaked('{"name":"run_command","arguments":{"command":"dir"}}'))
  const fine = [
    'a < b 且 c <| d，List<int> 正常',
    '用 `<tool_call>` 包裹 `{"name": "x"}`。',
    '```xml\n<invoke name="read_file"/>\n```\n以上是示例。',
    'F# 写作 `list |> map`，结尾是 <',
    '{"name":"demo","version":"1"}'
  ]
  for (const text of fine)
    for (let size = 1; size <= 9; size++) {
      const guard = new LeakGuard()
      let out = ''
      for (let i = 0; i < text.length; i += size) out += guard.push(text.slice(i, i + size))
      const end = guard.end()
      assert.deepEqual([out + end.rest, end.leaked, leaked(text)], [text, false, false])
    }
})

test('文本协议每轮只要求改正一次，不执行其他格式的调用', async (t) => {
  const prompts: string[] = []
  const replies = [dsml, '改正后的回复', dsml, '{"name":"run_command","arguments":{"command":"dir"}}']
  const adapter: TextAgent = {
    id: 'text',
    name: 'Text',
    models: async () => assert.fail(),
    run: async ({ prompt }) => {
      prompts.push(prompt)
      return replies[prompts.length - 1]
    }
  }
  const catalog = {
    model: 'example',
    data: [{ model: 'example', displayName: 'Example', isDefault: true, supportedReasoningEfforts: [] }]
  }
  const { session, events, calls } = converse(t, adapter, catalog, 'example')
  await session.start()
  await session.send('一', undefined, undefined, undefined, 'first')
  assert.deepEqual(events.at(-1), { type: 'complete', text: '改正后的回复' })
  assert.match(prompts[1], /previous reply was rejected/)
  await session.send('二', undefined, undefined, undefined, 'second')
  assert.equal(events.at(-1)?.type, 'failure')
  assert.match(JSON.stringify(events.at(-1)), /没有正确调用工具/)
  assert.equal(prompts.length, 4)
  assert.equal(calls.length, 0)
  assert.doesNotMatch(JSON.stringify(events), /DSML/)
  assert.equal(existsSync(join(tmpdir(), 'unexpected')), false)
})
