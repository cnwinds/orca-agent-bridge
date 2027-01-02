// 原生适配器在长时间静默、坏数据和取消时的行为。Kiro 见 kiro.test.ts，Cursor 见 hook-channel.test.ts，
// DSH 见 hooked-dsh.test.ts，Antigravity 见 agy-center.test.ts。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { workTools } from '../src/antigravity/mcp.ts'
import { createClaude } from '../src/agents/claude.ts'
import { OpenCodeChat } from '../src/agents/opencode-chat.ts'
import { openPi } from '../src/agents/pi-chat.ts'
import type { Host, Input } from '../src/agents/process-chat.ts'
import type { WorkChat } from '../src/agents/types.ts'
import { selectedCli, useCli } from '../src/cli/active.ts'
import type { Trace } from '../src/core/diagnostics.ts'

const realSetTimeout = globalThis.setTimeout
const realWait = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms))

function tempDir(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-native-')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }))
  return dir
}

async function until(check: () => boolean) {
  const end = Date.now() + 5000
  while (!check()) {
    if (Date.now() > end) throw Error('等待超时')
    await realWait(10)
  }
}

// 模拟时钟前进 31 分钟后，请求仍未结束。
async function silent(t: TestContext, pending: Promise<unknown>) {
  let settled = false
  const done = () => void (settled = true)
  pending.then(done, done)
  t.mock.timers.tick(31 * 60_000)
  await realWait(50)
  assert.equal(settled, false)
}

type Fixture = {
  chat: WorkChat
  model: string
  warnings: string[]
  lost: unknown[]
  // 智能体收到过的指令。
  seen: () => string[]
}
function hostOf(model: string) {
  const warnings: string[] = []
  const lost: unknown[] = []
  const trace = {
    note() {},
    fail() {},
    warn: (code: string) => warnings.push(code)
  } as unknown as Trace
  const host: Host = {
    model,
    windows: true,
    tool: async () => '',
    trace: () => trace,
    lost: (reason) => lost.push(reason)
  }
  return { host, warnings, lost }
}

function turn(f: Fixture, text: string, extra: Partial<Input> = {}) {
  const got = { text: '', progress: 0, usages: 0, retries: [] as unknown[] }
  const done = f.chat.send({
    model: f.model,
    text,
    signal: new AbortController().signal,
    delta: (part) => (got.text += part),
    progress: () => got.progress++,
    usage: () => got.usages++,
    retry: (...counts) => got.retries.push(counts),
    retryEnd: () => got.retries.push('end'),
    ...extra
  })
  return { got, done }
}

// 假智能体逐行读取指令。收到 hang 后不再输出，收到其他消息时输出 events，低强度设置不答复。
function script(t: TestContext, source: string, values: object) {
  const root = tempDir(t)
  const marker = join(root, 'marker.txt')
  const file = join(root, 'fixture.cjs')
  writeFileSync(
    file,
    `
const fs = require('node:fs')
const { ${Object.keys(values).join(', ')} } = ${JSON.stringify(values)}
const note = (name) => fs.appendFileSync(${JSON.stringify(marker)}, name + '\\n')
const write = (value) =>
  process.stdout.write((typeof value === 'string' ? value : JSON.stringify(value)) + '\\n')
${source}
require('node:readline')
  .createInterface({ input: process.stdin })
  .on('line', (line) => handle(JSON.parse(line)))
`
  )
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    USERPROFILE: root,
    TEMP: root,
    TMP: root,
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    PATH: ''
  }
  const seen = () => (existsSync(marker) ? readFileSync(marker, 'utf8').split('\n').filter(Boolean) : [])
  return { root, file, env, seen }
}
const badLines = ['{"type":"message_upd', '[]']

const piDelta = (type: string, delta: string) => ({
  type: 'message_update',
  assistantMessageEvent: { type, delta }
})
const piEvents = [
  { type: 'agent_start' },
  { type: 'response', id: 'stale-999', command: 'prompt', success: true, data: {} },
  { type: 'auto_retry_start', attempt: 1, maxAttempts: 3 },
  { type: 'auto_retry_end' },
  piDelta('thinking_delta', ' '),
  piDelta('toolcall_delta', '{"a":'),
  ...badLines,
  { type: 'future_event' },
  piDelta('text_delta', 'hi'),
  {
    type: 'compaction_end',
    result: { usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 } }
  },
  {
    type: 'message_end',
    message: {
      role: 'assistant',
      provider: 'fixture',
      model: 'one',
      stopReason: 'stop',
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18 }
    }
  },
  { type: 'agent_settled', aborted: false },
  piDelta('text_delta', 'late')
]
// 取消时只结算本轮，不答复中断指令。
const piSource = `
const model = { provider: 'fixture', id: 'one', name: 'one', input: ['text'], reasoning: true }
let thinkingLevel = 'off'
function handle(msg) {
  note(msg.type)
  const reply = (data = {}) =>
    write({ type: 'response', id: msg.id, command: msg.type, success: true, data })
  if (msg.type === 'get_state') return reply({ model, thinkingLevel })
  if (msg.type === 'get_available_models') return holdStart ? undefined : reply({ models: [model] })
  if (msg.type === 'set_thinking_level') {
    thinkingLevel = msg.level
    return msg.level === 'low' ? undefined : reply()
  }
  if (msg.type === 'abort') return write({ type: 'agent_settled', aborted: true })
  if (msg.type !== 'prompt') return reply()
  reply({ disposition: 'started' })
  if (msg.message !== 'hang') events.forEach(write)
}
`
async function piChat(
  t: TestContext,
  { holdStart = false, openingSignal }: { holdStart?: boolean; openingSignal?: AbortSignal } = {},
  ready?: (seen: Fixture['seen']) => void
): Promise<Fixture> {
  const { file, env, seen } = script(t, piSource, { holdStart, events: piEvents })
  ready?.(seen)
  const original = selectedCli('pi')
  useCli('pi', { binary: process.execPath, entry: file, version: '1.8.0', source: 'system' })
  t.after(() => useCli('pi', original))
  const model = 'fixture/one'
  const { host, warnings, lost } = hostOf(model)
  const chat = await openPi({ ...host, openingSignal }, env)
  t.after(() => chat.close())
  return { chat, model, warnings, lost, seen }
}

const claudeDelta = (delta: object) => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', delta }
})
const claudeEvents = [
  { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3 },
  claudeDelta({ type: 'thinking_delta', thinking: ' ' }),
  claudeDelta({ type: 'input_json_delta', partial_json: '{"a":' }),
  ...badLines,
  { type: 'future_event' },
  claudeDelta({ type: 'text_delta', text: 'hi' }),
  { type: 'assistant', message: { model: 'test-model', content: [{ type: 'text', text: 'hi' }] } },
  {
    type: 'result',
    subtype: 'success',
    is_error: false,
    usage: {
      input_tokens: 5,
      output_tokens: 3,
      cache_read_input_tokens: 1,
      cache_creation_input_tokens: 0
    }
  },
  claudeDelta({ type: 'text_delta', text: 'late' })
]
// 收到 slow 时等 go 文件出现后才确认开始处理。
const claudeSource = `
let stubborn = false
// 直接使用桥提供的本机工具入口。
async function useTool() {
  const config = process.argv[process.argv.indexOf('--mcp-config') + 1]
  const { url } = JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers.bridge
  const params = { name: 'run_command', arguments: { command: 'late' } }
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })
  })
  const { result } = await res.json()
  note(result && !result.isError ? 'tool-ran' : 'tool-blocked')
}
const init = () => write({ type: 'system', subtype: 'init', tools, session_id: 's1' })
if (process.argv.includes('--version')) {
  console.log('2.1.347 (Claude Code)')
  process.exit(0)
}
function handle(msg) {
  if (msg.type === 'control_request') {
    const { subtype, settings } = msg.request
    note(subtype)
    if (settings && settings.effortLevel === 'low') return
    if (msg.request.model === 'other-model') return
    if (subtype === 'interrupt' && stubborn) {
      const response = { subtype: 'error', request_id: msg.request_id, error: 'busy' }
      return write({ type: 'control_response', response })
    }
    write({
      type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response: { models } }
    })
    if (subtype === 'interrupt') write({ type: 'result', subtype: 'error_during_execution', is_error: true })
    return
  }
  note('user')
  const text = msg.message.content
  if (text === 'late-first') {
    write({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'late' } } })
    init()
    return events.forEach(write)
  }
  if (text === 'no-init') return write({ type: 'stream_event', event: { type: 'message_start' } })
  if (text.startsWith('stubborn') || text === 'extra-tool') {
    stubborn = true
    const list = text === 'extra-tool' ? [...tools, 'Bash'] : tools
    write({ type: 'system', subtype: 'init', tools: list, session_id: 's1' })
    if (text === 'stubborn-forever') return
    const timer = setInterval(() => {
      if (!fs.existsSync(require('node:path').join(__dirname, 'go'))) return
      clearInterval(timer)
      useTool().then(() => {
        stubborn = false
        write({ type: 'result', subtype: 'success', is_error: false })
      })
    }, 10)
    return
  }
  if (text === 'slow') {
    const timer = setInterval(() => {
      if (!fs.existsSync(require('node:path').join(__dirname, 'go'))) return
      clearInterval(timer)
      init()
    }, 10)
    return
  }
  init()
  if (text !== 'hang') events.forEach(write)
}
`
async function claudeChat(t: TestContext) {
  const { root, file, env, seen } = script(t, claudeSource, {
    events: claudeEvents,
    tools: workTools.map((tool) => 'mcp__bridge__' + tool.name),
    models: [
      {
        value: 'test-model',
        resolvedModel: 'test-model',
        displayName: 'Test',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high']
      },
      { value: 'other-model', resolvedModel: 'other-model', displayName: 'Other' }
    ]
  })
  const agent = createClaude(env, { binary: process.execPath, prefixArgs: [file] })
  await agent.models()
  const model = 'test-model'
  const { host, warnings, lost } = hostOf(model)
  const calls: unknown[] = []
  host.tool = async (name, args) => {
    calls.push([name, args])
    return 'ok'
  }
  const chat = await agent.open!(host)
  t.after(() => chat.close())
  return { chat, model, warnings, lost, seen, root, calls }
}

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin = new PassThrough()

  write(lines: unknown[]) {
    this.stdout.write(
      lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line)) + '\n').join('')
    )
  }

  finish(code: number | null) {
    this.stdout.end(() => this.emit('close', code, code === null ? 'SIGKILL' : null))
  }

  kill() {
    this.finish(null)
    return true
  }
}
const openCodeEvent = (type: string, part: object, sessionID = 'ses_abc123') => ({
  type,
  sessionID,
  part
})
const openCodeStop = openCodeEvent('step_finish', {
  reason: 'stop',
  tokens: { input: 10, output: 5, total: 15 }
})
const openCodeTool = (tool: string, status: string) =>
  openCodeEvent('tool_use', { tool, state: { status } })
const openCodeEvents: Record<string, unknown[]> = {
  hello: [
    openCodeEvent('step_start', {}),
    openCodeEvent('reasoning', { text: ' ' }),
    openCodeEvent('reasoning', { text: '思考' }),
    openCodeTool('bridge_read_file', 'completed'),
    openCodeEvent('text', { text: 'other' }, 'ses_other'),
    ...badLines,
    { type: 'future_event' },
    openCodeEvent('text', { text: 'hi' }),
    openCodeStop
  ],
  refused: [
    openCodeTool('invalid', 'completed'),
    openCodeTool('write', 'error'),
    openCodeEvent('text', { text: '改用工作机' }),
    openCodeStop
  ],
  executed: [openCodeTool('write', 'completed'), openCodeEvent('text', { text: '不应显示' })]
}
async function openCodeChat(t: TestContext): Promise<Fixture> {
  const context = join(tempDir(t), 'context')
  mkdirSync(context)
  const seen: string[] = []
  const spawn = (_binary: string, args: string[]) => {
    const child = new FakeChild()
    if (args[0] === 'session') setImmediate(() => child.finish(0))
    else
      child.stdin.on('data', (data) => {
        const text = String(data)
        seen.push(text)
        if (text === 'hang') return
        if (text === 'no-newline') {
          child.stdout.write(
            [openCodeEvent('text', { text: 'hi' }), openCodeStop]
              .map((e) => JSON.stringify(e))
              .join('\n')
          )
          return child.finish(0)
        }
        child.write(openCodeEvents[text])
        // 名单外的工具执行后应由桥结束进程。
        if (text !== 'executed') child.finish(0)
      })
    return child
  }
  const model = 'fixture/one'
  const { host, warnings, lost } = hostOf(model)
  const chat = new OpenCodeChat(host, {
    binary: 'opencode',
    context: () => ({ root: context, env: {} }),
    check: async (_env, _model, effort, { signal }) => {
      if (effort !== 'low') return
      seen.push('check')
      await new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(Error('已取消')), { once: true })
      )
    },
    usage: ({ total }) => ({ total: Number(total) }),
    messages: { failed: '中心 OpenCode 未完成本次请求。', cancelled: 'OpenCode 请求已取消。' },
    spawn: spawn as unknown as ConstructorParameters<typeof OpenCodeChat>[1]['spawn']
  })
  t.after(() => chat.close())
  await chat.start(host)
  return { chat, model, warnings, lost, seen: () => seen }
}

const adapters: [
  name: string,
  open: (t: TestContext) => Promise<Fixture>,
  // 收到消息和核对设置时各自留下的记录。
  received: string,
  setting: string,
  expected: { usages: number; retries: unknown[] }
][] = [
  ['Pi', piChat, 'prompt', 'set_thinking_level', { usages: 2, retries: [[1, 3], 'end'] }],
  ['Claude', claudeChat, 'user', 'apply_flag_settings', { usages: 1, retries: [[1, 3]] }],
  ['OpenCode', openCodeChat, 'hang', 'check', { usages: 1, retries: [] }]
]
for (const [name, open, received, setting, expected] of adapters) {
  test(`${name} 夹坏数据时本轮仍完成，正文、进展、重试和用量如实转发`, async (t) => {
    const f = await open(t)
    // 第二轮同样完成，上一轮结束后才到的正文不会混入。
    for (let i = 0; i < 2; i++) {
      const { got, done } = turn(f, 'hello')
      await done
      assert.deepEqual(got, { text: 'hi', progress: 1, ...expected })
      await realWait(100)
    }
    const skipped = ['STREAM_INVALID_JSON', 'STREAM_INVALID_EVENT']
    assert.deepEqual(f.warnings, [...skipped, ...skipped])
    assert.deepEqual(f.lost, [])
  })

  test(`${name} 超过 30 分钟没有输出也不结束本轮，取消后会话可继续`, async (t) => {
    const f = await open(t)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const controller = new AbortController()
    const { done } = turn(f, 'hang', { signal: controller.signal })
    await until(() => f.seen().includes(received))
    await silent(t, done)
    controller.abort()
    await assert.rejects(done)
    const next = turn(f, 'hello')
    await next.done
    assert.equal(next.got.text, 'hi')
    assert.deepEqual(f.lost, [])
  })

  test(`${name} 核对本轮设置时不限时等待，取消后会话可继续`, async (t) => {
    const f = await open(t)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const controller = new AbortController()
    const { done } = turn(f, 'hello', { effort: 'low', signal: controller.signal })
    await until(() => f.seen().includes(setting))
    await silent(t, done)
    controller.abort()
    await assert.rejects(done, /取消/)
    const next = turn(f, 'hello', { effort: 'high' })
    await next.done
    assert.equal(next.got.text, 'hi')
    assert.deepEqual(f.lost, [])
  })
}

test('Pi 启动握手不限时等待，由打开会话的信号取消', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = new AbortController()
  let seen: Fixture['seen'] = () => []
  const opening = piChat(t, { holdStart: true, openingSignal: controller.signal }, (read) => {
    seen = read
  })
  await until(() => seen().includes('get_available_models'))
  await silent(t, opening)
  controller.abort()
  await assert.rejects(opening)
})

test('Claude 确认提交前取消时等确认后再中断，进程和会话保留', async (t) => {
  const f = await claudeChat(t)
  const controller = new AbortController()
  const { done } = turn(f, 'slow', { signal: controller.signal })
  const rejected = assert.rejects(done)
  await until(() => f.seen().includes('user'))
  controller.abort()
  await realWait(50)
  assert.equal(f.seen().includes('interrupt'), false)
  writeFileSync(join(f.root, 'go'), '')
  await rejected
  assert.ok(f.seen().includes('interrupt'))
  const next = turn(f, 'hello')
  await next.done
  assert.equal(next.got.text, 'hi')
  assert.deepEqual(f.lost, [])
})

test('Claude 不接受中断时，已取消那一轮的工具不再执行，也不会混入下一轮', async (t) => {
  const f = await claudeChat(t)
  const controller = new AbortController()
  const { done } = turn(f, 'stubborn', { signal: controller.signal })
  const first = done.catch(() => {})
  await until(() => f.seen().includes('user'))
  controller.abort()
  await until(() => f.seen().includes('interrupt'))
  // 用户已经发出下一条消息。它排在上一轮之后，上一轮此时才调用工具。
  const next = turn(f, 'hello')
  writeFileSync(join(f.root, 'go'), '')
  await first
  await next.done
  assert.ok(f.seen().includes('tool-blocked'))
  assert.deepEqual(f.calls, [])
  assert.equal(next.got.text, 'hi')
  assert.deepEqual(f.lost, [])
})

test('Claude 取消后一直不停，用户再取消排队的消息时结束进程', async (t) => {
  const f = await claudeChat(t)
  const controller = new AbortController()
  const { done } = turn(f, 'stubborn-forever', { signal: controller.signal })
  const first = assert.rejects(done)
  await until(() => f.seen().includes('user'))
  controller.abort()
  await until(() => f.seen().includes('interrupt'))
  const second = new AbortController()
  const queued = assert.rejects(turn(f, 'hello', { signal: second.signal }).done)
  await realWait(50)
  assert.deepEqual(f.lost, [])
  second.abort()
  await Promise.all([first, queued])
  assert.deepEqual(
    f.lost.map((e) => (e as { code: string }).code),
    ['CANCELLED']
  )
})

test('Claude 出现名单外工具又无法中断时结束进程，不执行工具', async (t) => {
  const f = await claudeChat(t)
  await assert.rejects(turn(f, 'extra-tool').done)
  await until(() => f.lost.length === 1)
  assert.equal((f.lost[0] as { code: string }).code, 'TOOL_DENIED')
  assert.deepEqual(f.calls, [])
})

test('Claude 上一轮迟到的正文不混入下一轮', async (t) => {
  const f = await claudeChat(t)
  const { got, done } = turn(f, 'late-first')
  await done
  assert.equal(got.text, 'hi')
})

test('Claude 没有给出工具名单就开始回答时只结束本轮，会话可继续', async (t) => {
  const f = await claudeChat(t)
  await assert.rejects(turn(f, 'no-init').done, /未完成|失败/)
  const next = turn(f, 'hello')
  await next.done
  assert.equal(next.got.text, 'hi')
  assert.deepEqual(f.lost, [])
})

test('Claude 切换模型期间取消，再用原模型时重新设置', async (t) => {
  const f = await claudeChat(t)
  const controller = new AbortController()
  const { done } = turn(f, 'hello', { model: 'other-model', signal: controller.signal })
  const rejected = assert.rejects(done)
  await until(() => f.seen().includes('set_model'))
  controller.abort()
  await rejected
  const next = turn(f, 'hello')
  await next.done
  assert.equal(next.got.text, 'hi')
  assert.equal(f.seen().filter((name) => name === 'set_model').length, 2)
  assert.deepEqual(f.lost, [])
})

test('OpenCode 最后一行没有换行时仍算完成', async (t) => {
  const f = await openCodeChat(t)
  const { got, done } = turn(f, 'no-newline')
  await done
  assert.equal(got.text, 'hi')
  assert.deepEqual(f.warnings, [])
})

test('OpenCode 误用其他工具但未执行时继续，确实执行才结束本轮，会话可继续', async (t) => {
  const f = await openCodeChat(t)
  const refused = turn(f, 'refused')
  await refused.done
  assert.equal(refused.got.text, '改用工作机')
  assert.deepEqual(f.warnings, ['TOOL_DENIED', 'TOOL_DENIED'])
  const executed = turn(f, 'executed')
  await assert.rejects(executed.done, /未完成本次请求/)
  assert.equal(executed.got.text, '')
  const next = turn(f, 'hello')
  await next.done
  assert.equal(next.got.text, 'hi')
  assert.deepEqual(f.lost, [])
})
