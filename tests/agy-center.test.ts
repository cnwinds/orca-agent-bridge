import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { modelCatalog, chooseModel, privateEnv, verifiedAgy } from '../src/antigravity/catalog.ts'
import { AntigravitySession, permission } from '../src/antigravity/session.ts'
import type { CodexEvent } from '../src/core/api.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { Diagnostics, sanitize, type Trace } from '../src/core/diagnostics.ts'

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

test('Antigravity 长时间没有输出时只显示等待，超过 30 分钟仍可完成', async (t) => {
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
  events.length = 0
  const next = agent.send('下一轮', undefined, undefined, {}, 'next')
  t.mock.timers.tick(31 * 60_000)
  chunk('', 'plan')
  chunk('无关', 'agent_message_chunk', 'other')
  t.mock.timers.tick(31 * 60_000)
  chunk('仍在')
  acp.packet({ id: prompt, result: { stopReason: 'end_turn' } })
  await next
  assert.deepEqual(events, [
    { type: 'delta', text: '仍在' },
    { type: 'complete', text: '仍在' }
  ])
  assert.deepEqual(fatal, [])
})

// 每轮先逐条输出 lines（字符串原样写出），再给出结果。没有 reply 时等收到取消才结束。
type Turn = { lines: (string | object)[]; reply?: object }

// 替换子进程，保留真实的启动、分行和 ACP 处理。
async function launched(t: TestContext, turns: Turn[], trace: () => Trace) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'agy-center-')))
  const bin = process.platform === 'win32' ? join(home, 'agy', 'bin') : join(home, '.local', 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, process.platform === 'win32' ? 'agy.exe' : 'agy'), '')
  const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, HOME: process.env.HOME }
  Object.assign(process.env, { LOCALAPPDATA: home, HOME: home })
  t.after(() => {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    rmSync(home, { recursive: true, force: true })
  })
  const proc = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    kill: () => true
  })
  const methods: string[] = []
  const send = (data: object) => proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
  let prompt = 0
  const answers: Record<string, () => object> = {
    initialize: () => ({
      protocolVersion: 1,
      agentInfo: { name: 'Antigravity ACP Server', version: verifiedAgy },
      agentCapabilities: { mcpCapabilities: { http: true } }
    }),
    'session/new': () => ({
      sessionId: 'fixture',
      models: { availableModels: [{ modelId: 'plain', name: 'plain' }], currentModelId: 'plain' }
    })
  }
  const input = createInterface({ input: proc.stdin })
  input.on('line', (line) => {
    const { id, method } = JSON.parse(line)
    methods.push(method)
    if (method === 'session/cancel') return send({ id: prompt, result: { stopReason: 'cancelled' } })
    if (method !== 'session/prompt') return send({ id, result: answers[method]() })
    prompt = id
    const turn = turns.shift()!
    for (const item of turn.lines)
      if (typeof item === 'string') proc.stdout.write(item + '\n')
      else send({ method: 'session/update', params: { sessionId: 'fixture', update: item } })
    if (turn.reply) send({ id, ...turn.reply })
  })
  input.once('close', () => {
    proc.exitCode = 0
    proc.emit('close', 0, null)
  })
  const spawn = t.mock.method(childProcess, 'spawn', () => proc)
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
  })
  const events: CodexEvent[] = []
  const fatal: string[] = []
  const agent = new AntigravitySession({
    model: 'plain',
    windows: false,
    fullAccess: false,
    emit: (e) => events.push(e),
    fatal: (message) => fatal.push(message),
    tool: () => assert.fail('本用例不应调用工作机'),
    trace
  })
  t.after(() => agent.close())
  await agent.start()
  assert.equal(spawn.mock.callCount(), 1)
  const run = async (id: string) => {
    events.length = 0
    await agent.send('你好', undefined, undefined, {}, id)
    return events.at(-1)
  }
  return { run, methods, fatal }
}
const said = (text: string) => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text }
})
const used = (status: string, name?: string) => ({
  sessionUpdate: name ? 'tool_call' : 'tool_call_update',
  toolCallId: 'own',
  ...(name && { name }),
  status
})
const done = { result: { stopReason: 'end_turn' } }

test('Antigravity 夹一行坏数据仍完成，单轮失败后同一会话可继续', { timeout: 10000 }, async (t) => {
  const d = new Diagnostics(new DiagnosticStore(undefined, sanitize))
  t.after(() => d.close())
  let trace = d.begin('center', 'stream', { agent: 'antigravity' })
  const { run, methods, fatal } = await launched(
    t,
    [
      { lines: [said('前'), '{"method":', '[]', said('后')], reply: done },
      { lines: [], reply: { error: { code: -32000, message: 'quota' } } },
      { lines: [said('片段')], reply: { result: { stopReason: 'refusal' } } },
      // 误用自带工具但没有执行，模型可以接着改用工作机工具。
      { lines: [used('pending', 'run_command'), used('failed'), said('改用工作机')], reply: done },
      { lines: [used('pending', 'run_command'), used('completed'), said('不应转发')] },
      { lines: [said('恢复')], reply: done }
    ],
    () => trace
  )
  const turn = async (id: string) => {
    trace = d.begin('center', 'stream', { agent: 'antigravity' })
    const event = await run(id)
    const { rows } = await d.query({ ref: trace.ref }, [])
    return { event, codes: rows.map((row) => row.code) }
  }
  assert.deepEqual(await turn('bad-line'), {
    event: { type: 'complete', text: '前后' },
    codes: ['STREAM_INVALID_JSON']
  })
  const rejected = await turn('rpc-error')
  assert.equal(rejected.event?.type, 'failure')
  assert.deepEqual(rejected.codes, ['AGENT_RPC_FAILED'])
  const stopped = await turn('bad-stop')
  assert.equal(stopped.event?.type, 'failure')
  assert.deepEqual(stopped.codes, ['STREAM_INVALID_EVENT'])
  assert.deepEqual(await turn('tool-refused'), {
    event: { type: 'complete', text: '改用工作机' },
    codes: ['TOOL_DENIED']
  })
  assert.equal(methods.includes('session/cancel'), false)
  const executed = await turn('tool-executed')
  assert.equal(executed.event?.type, 'failure')
  assert.ok(executed.codes.includes('TOOL_DENIED'))
  assert.equal(methods.at(-1), 'session/cancel')
  assert.deepEqual(await turn('recovered'), { event: { type: 'complete', text: '恢复' }, codes: [] })
  assert.deepEqual(fatal, [])
})
