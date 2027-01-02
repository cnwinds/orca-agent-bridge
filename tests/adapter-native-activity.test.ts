import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { workTools } from '../src/antigravity/mcp.ts'
import { createClaude } from '../src/agents/claude.ts'
import { HookedChat } from '../src/agents/hooked/chat.ts'
import { createKiro } from '../src/agents/kiro.ts'
import { OpenCodeChat } from '../src/agents/opencode-chat.ts'
import { openPi } from '../src/agents/pi-chat.ts'
import type { KiroSpawn } from '../src/agents/kiro-chat.ts'
import type { Host, Input } from '../src/agents/process-chat.ts'
import { selectedCli, useCli } from '../src/cli/active.ts'
import type { Fault } from '../src/core/diagnostics.ts'

const realSetTimeout = globalThis.setTimeout
const realWait = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms))

function tempDir(t: TestContext, prefix: string) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }))
  return dir
}

async function until(check: () => boolean, timeout = 5000) {
  const end = Date.now() + timeout
  while (!check()) {
    if (Date.now() > end) throw Error('等待超时')
    await realWait(10)
  }
}

async function markerHas(file: string, value: string, timeout = 5000) {
  await until(() => existsSync(file) && readFileSync(file, 'utf8').includes(value + '\n'), timeout)
}

async function markerCount(file: string, value: string, count: number, timeout = 5000) {
  await until(
    () =>
      existsSync(file) &&
      readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line === value).length >= count,
    timeout
  )
}

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin = new PassThrough()
  readonly killed: string[] = []
  private closed = false
  private closeEmitted = false

  constructor() {
    super()
    this.stdin.on('data', () => {})
  }

  line(value: unknown) {
    if (!this.closed) this.stdout.write(JSON.stringify(value) + '\n')
  }

  finish(code: number | null) {
    if (this.closed) return
    this.closed = true
    this.stdout.end()
    this.stderr.end()
    setImmediate(() => {
      if (this.closeEmitted) return
      this.closeEmitted = true
      this.emit('close', code, code === null ? 'SIGKILL' : null)
    })
  }

  kill(signal?: string | number) {
    this.killed.push(String(signal ?? 'SIGTERM'))
    this.finish(null)
    return true
  }
}

function hostOf(
  model: string,
  options: {
    activity?: () => void
    lost?: (reason?: Fault) => void
    windows?: boolean
    tool?: Host['tool']
  } = {}
): Host {
  return {
    model,
    windows: options.windows ?? true,
    tool: options.tool ?? (async () => ''),
    lost: options.lost ?? (() => {}),
    ...(options.activity && { activity: options.activity })
  }
}

function inputOf(
  text: string,
  options: {
    model: string
    effort?: string
    signal?: AbortSignal
    activity?: () => void
    delta?: (text: string) => void
    progress?: () => void
    usage?: Input['usage']
    retry?: Input['retry']
    retryEnd?: Input['retryEnd']
  }
): Input {
  return {
    model: options.model,
    ...(options.effort && { effort: options.effort }),
    text,
    signal: options.signal ?? new AbortController().signal,
    delta: options.delta ?? (() => {}),
    ...(options.progress && { progress: options.progress }),
    ...(options.usage && { usage: options.usage }),
    ...(options.retry && { retry: options.retry }),
    ...(options.retryEnd && { retryEnd: options.retryEnd }),
    ...(options.activity && { activity: options.activity })
  }
}

function piScript(options: {
  mode: 'activity' | 'delayed' | 'hold-settings' | 'hold-prompt' | 'steer' | 'abort-late' | 'hold-start'
  marker: string
}) {
  return `
const fs = require('node:fs')
const marker = ${JSON.stringify(options.marker)}
const mode = ${JSON.stringify(options.mode)}
const note = (name) => fs.appendFileSync(marker, name + '\\n')
let model = { provider: 'fixture', id: 'one', name: 'one', input: ['text'] }
let thinking = 'off'
let promptText = ''
let prompts = 0
let buffer = ''
const write = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
const reply = (msg, data = {}) =>
  write({ type: 'response', id: msg.id, command: msg.type, success: true, data })
const answer = () =>
  write({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
      provider: model.provider,
      model: model.id,
      stopReason: 'stop',
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18 }
    }
  })
const finish = () => {
  write({ type: 'agent_start' })
  answer()
  write({ type: 'agent_settled', aborted: false })
}
const events = () => {
  write({ type: 'agent_start' })
  write({ type: 'response', id: 'stale-999', command: 'prompt', success: true, data: {} })
  write({ type: 'turn_start' })
  write({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3 })
  write({ type: 'auto_retry_end' })
  write({ type: 'message_end', message: { role: 'user', content: promptText } })
  write({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: ' ' } })
  write({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', delta: '{"a":' } })
  write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } })
  write({ type: 'tool_execution_start', toolName: 'read_file' })
  write({ type: 'compaction_end', result: { usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 } } })
  answer()
  write({ type: 'agent_settled', aborted: false })
  setTimeout(() => write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'late' } }), 150)
}
const handle = (msg) => {
  if (msg.type === 'get_state') return reply(msg, { model, thinkingLevel: thinking })
  if (msg.type === 'get_available_models' && mode === 'hold-start') return
  if (msg.type === 'get_available_models')
    return reply(msg, {
      models: [
        {
          provider: 'fixture',
          id: 'one',
          name: 'one',
          input: ['text'],
          reasoning: true,
          thinkingLevelMap: { xhigh: 'xhigh', max: 'max' }
        }
      ]
    })
  if (msg.type === 'set_model') {
    note('set_model')
    model = { ...model, provider: msg.provider, id: msg.modelId }
    if (mode === 'delayed') return setTimeout(() => reply(msg), 250)
    return reply(msg)
  }
  if (msg.type === 'set_thinking_level') {
    note('set_thinking_level')
    thinking = msg.level
    if (mode === 'hold-settings') return
    if (mode === 'delayed') return setTimeout(() => reply(msg), 250)
    return reply(msg)
  }
  if (msg.type === 'clear_queue') return reply(msg, { steering: [], followUp: [] })
  if (msg.type === 'abort') {
    note('abort')
    if (mode === 'abort-late') {
      write({ type: 'agent_settled', aborted: true })
      return
    }
    return reply(msg)
  }
  if (msg.type === 'prompt') {
    if (msg.streamingBehavior) {
      note('steer')
      reply(msg, { disposition: 'queued' })
      if (mode === 'steer') {
        write({ type: 'message_end', message: { role: 'user', content: msg.message } })
        answer()
        write({ type: 'agent_settled', aborted: false })
      }
      return
    }
    note('prompt')
    prompts += 1
    promptText = msg.message
    if (mode === 'hold-prompt') return
    if (mode === 'delayed')
      return setTimeout(() => {
        reply(msg, { disposition: 'started' })
        finish()
      }, 250)
    if (mode === 'abort-late' && prompts > 1)
      return setTimeout(() => {
        reply(msg, { disposition: 'started' })
        finish()
      }, 200)
    reply(msg, { disposition: 'started' })
    if (mode === 'activity') events()
    else if (mode === 'steer' || mode === 'abort-late') return
    else finish()
  }
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, i).trim()
    buffer = buffer.slice(i + 1)
    if (line) handle(JSON.parse(line))
  }
})
process.stdin.on('end', () => process.exit(0))
process.stdin.resume()
`
}

async function piChat(
  t: TestContext,
  options: {
    mode: Parameters<typeof piScript>[0]['mode']
    openingSignal?: AbortSignal
    activity?: () => void
    lost?: (reason?: Fault) => void
  }
) {
  const root = tempDir(t, 'activity-pi-')
  const marker = join(root, 'marker.txt')
  const script = join(root, 'pi-fixture.cjs')
  writeFileSync(script, piScript({ mode: options.mode, marker }))
  const original = selectedCli('pi')
  useCli('pi', { binary: process.execPath, entry: script, version: '1.8.0', source: 'system' })
  t.after(() => (original ? useCli('pi', original) : useCli('pi')))
  const chat = await openPi(
    {
      ...hostOf('fixture/one', { activity: options.activity, lost: options.lost, windows: false }),
      openingSignal: options.openingSignal
    },
    {
      HOME: root,
      USERPROFILE: root,
      TEMP: root,
      TMP: root,
      SystemRoot: process.env.SystemRoot,
      windir: process.env.windir,
      PATH: ''
    }
  )
  t.after(() => chat.close())
  return { chat, marker, root }
}

test('Pi 启动握手超过 15 秒时仍由本轮信号取消', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = new AbortController()
  let started = false
  let settled = false
  const opening = piChat(t, {
    mode: 'hold-start',
    openingSignal: controller.signal,
    activity: () => {
      started = true
    }
  })
  const rejection = assert.rejects(opening).then(() => {
    settled = true
  })
  try {
    await until(() => started)
    t.mock.timers.tick(16_000)
    await realWait(60)
    assert.equal(settled, false)
  } finally {
    controller.abort()
  }
  await rejection
})

test('Pi 原生事件逐个报告活动，跳过未知回包和过期事件且不改变重试用量状态', async (t) => {
  let hostActivity = 0
  let inputActivity = 0
  const deltas: string[] = []
  const usages: unknown[] = []
  const retries: unknown[][] = []
  let retryEnds = 0
  let progress = 0
  const { chat } = await piChat(t, { mode: 'activity', activity: () => hostActivity++ })
  await chat.send(
    inputOf('hello', {
      model: 'fixture/one',
      activity: () => inputActivity++,
      delta: (text) => deltas.push(text),
      progress: () => progress++,
      usage: (counts) => usages.push(counts),
      retry: (...args) => retries.push(args),
      retryEnd: () => retryEnds++
    })
  )
  assert.equal(inputActivity, 14)
  assert.equal(hostActivity, 2) // 启动时的状态和模型回包
  assert.deepEqual(deltas, ['hi'])
  assert.deepEqual(retries, [[1, 3]])
  assert.equal(retryEnds, 1)
  assert.equal(progress, 1)
  assert.equal(usages.length, 2)
  await realWait(250)
  assert.equal(inputActivity, 14)
})

test('Pi 提示与插话 RPC 匹配回包续时，未知回包不续时', async (t) => {
  let activity = 0
  let accepted = 0
  const { chat, marker } = await piChat(t, { mode: 'steer' })
  const pending = chat.send(
    inputOf('hello', {
      model: 'fixture/one',
      activity: () => activity++,
      delta: () => {}
    })
  )
  await markerHas(marker, 'prompt')
  await until(() => activity === 2)
  assert.equal(
    chat.steer?.('补充', [], () => accepted++),
    true
  )
  await markerHas(marker, 'steer')
  await pending
  assert.equal(accepted, 1)
  assert.equal(activity, 6)
})

test('Pi 先结算取消且不再答复中断 RPC 时，下一轮可以继续', async (t) => {
  const { chat, marker } = await piChat(t, { mode: 'abort-late' })
  let activity = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const first = new AbortController()
    let accepted = false
    const turn = chat.send({
      ...inputOf('hello', { model: 'fixture/one', signal: first.signal }),
      steerReady: () => {
        accepted = true
      }
    })
    const rejected = assert.rejects(turn)
    await until(() => accepted)
    first.abort()
    await markerHas(marker, 'abort')
    await rejected
    const next = chat.send(inputOf('hello', { model: 'fixture/one', activity: () => activity++ }))
    await markerCount(marker, 'prompt', 2)
    t.mock.timers.tick(9000)
    await realWait(60)
    await next
    assert.ok(activity > 0)
  } finally {
    t.mock.timers.reset()
  }
})

test('Pi 运行中的设置和提示 RPC 不受固定 15 秒计时器中断', async (t) => {
  const { chat, marker } = await piChat(t, { mode: 'delayed' })
  let activity = 0
  let done = false
  let failure: unknown
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const pending = chat
      .send(inputOf('hello', { model: 'fixture/one', effort: 'high', activity: () => activity++ }))
      .then(
        () => {
          done = true
        },
        (error) => {
          failure = error
          done = true
        }
      )
    await markerHas(marker, 'set_thinking_level')
    t.mock.timers.tick(16000)
    await realWait(60)
    assert.equal(done, false)
    await markerHas(marker, 'prompt')
    t.mock.timers.tick(16000)
    await realWait(60)
    assert.equal(done, false)
    await pending
    assert.equal(failure, undefined)
    assert.equal(done, true)
    assert.equal(activity, 6)
  } finally {
    t.mock.timers.reset()
  }
})

test('Pi 设置等待中被取消时立即解除悬挂等待，不误报会话退出', async (t) => {
  const lost: (Fault | undefined)[] = []
  const { chat, marker } = await piChat(t, {
    mode: 'hold-settings',
    lost: (reason) => lost.push(reason)
  })
  const controller = new AbortController()
  const pending = chat.send(
    inputOf('hello', { model: 'fixture/one', effort: 'high', signal: controller.signal })
  )
  await markerHas(marker, 'set_thinking_level')
  controller.abort()
  await assert.rejects(pending, /取消/)
  assert.equal(lost.length, 0)
})

test('Pi 提交等待中被取消时结束进程并报告取消', async (t) => {
  const lost: (Fault | undefined)[] = []
  const { chat, marker } = await piChat(t, { mode: 'hold-prompt', lost: (reason) => lost.push(reason) })
  const controller = new AbortController()
  const pending = chat.send(inputOf('hello', { model: 'fixture/one', signal: controller.signal }))
  await markerHas(marker, 'prompt')
  controller.abort()
  await assert.rejects(pending, /取消/)
  await until(() => lost.length === 1)
  assert.equal(lost[0]?.code, 'CANCELLED')
})

function claudeScript(options: {
  mode: 'activity' | 'delayed' | 'hold-control' | 'hold-init'
  marker: string
}) {
  const names = workTools.map((tool) => 'mcp__bridge__' + tool.name).sort()
  return `
const fs = require('node:fs')
const marker = ${JSON.stringify(options.marker)}
const mode = ${JSON.stringify(options.mode)}
const names = ${JSON.stringify(names)}
const note = (name) => fs.appendFileSync(marker, name + '\\n')
const write = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('2.1.347 (Claude Code)')
  process.exit(0)
}
if (!args.includes('--include-partial-messages')) {
  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let i
    while ((i = buffer.indexOf('\\n')) >= 0) {
      const line = buffer.slice(0, i).trim()
      buffer = buffer.slice(i + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'list_models')
        write({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: msg.request_id,
            response: {
              models: [
                {
                  value: 'test-model',
                  resolvedModel: 'test-model',
                  displayName: 'Test',
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'high']
                }
              ]
            }
          }
        })
    }
  })
  process.stdin.on('end', () => process.exit(0))
  process.stdin.resume()
} else {
  let buffer = ''
  const usage = { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 1, cache_creation_input_tokens: 0 }
  const handle = (msg) => {
    if (msg.type === 'control_request') {
      const subtype = msg.request && msg.request.subtype
      if (subtype === 'apply_flag_settings' || subtype === 'set_model') {
        note(subtype)
        if (mode === 'hold-control') return
        if (mode === 'delayed')
          return setTimeout(
            () =>
              write({
                type: 'control_response',
                response: { subtype: 'success', request_id: msg.request_id, response: {} }
              }),
            250
          )
      }
      return write({
        type: 'control_response',
        response: { subtype: 'success', request_id: msg.request_id, response: {} }
      })
    }
    if (msg.type === 'user') {
      note('user')
      if (mode === 'hold-init') return
      const start = () => {
        if (mode === 'activity') {
          write({ type: 'system', subtype: 'init', tools: names, session_id: 's1' })
          write({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3 })
          write({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } })
          write({
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: ' ' } }
          })
          write({
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } }
          })
          write({
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"a":' } }
          })
          write({ type: 'assistant', message: { model: 'test-model', content: [{ type: 'text', text: 'hello' }] } })
          write({ type: 'result', subtype: 'success', is_error: false, usage })
          setTimeout(
            () =>
              write({
                type: 'stream_event',
                event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'late' } }
              }),
            150
          )
        } else {
          write({ type: 'system', subtype: 'init', tools: names, session_id: 's1' })
          write({ type: 'result', subtype: 'success', is_error: false, usage })
        }
      }
      if (mode === 'delayed') setTimeout(start, 250)
      else start()
    }
  }
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let i
    while ((i = buffer.indexOf('\\n')) >= 0) {
      const line = buffer.slice(0, i).trim()
      buffer = buffer.slice(i + 1)
      if (line) handle(JSON.parse(line))
    }
  })
  process.stdin.on('end', () => process.exit(0))
  process.stdin.resume()
}
`
}

async function claudeChat(
  t: TestContext,
  options: {
    mode: Parameters<typeof claudeScript>[0]['mode']
    activity?: () => void
    lost?: (reason?: Fault) => void
  }
) {
  const root = tempDir(t, 'activity-claude-')
  const marker = join(root, 'marker.txt')
  const script = join(root, 'claude-fixture.cjs')
  writeFileSync(script, claudeScript({ mode: options.mode, marker }))
  const agent = createClaude(
    {
      HOME: root,
      USERPROFILE: root,
      TEMP: root,
      TMP: root,
      SystemRoot: process.env.SystemRoot,
      windir: process.env.windir,
      PATH: ''
    },
    { binary: process.execPath, prefixArgs: [script] }
  )
  await agent.models()
  const chat = await agent.open!(
    hostOf('test-model', { activity: options.activity, lost: options.lost })
  )
  t.after(() => chat.close())
  return { chat, marker, root }
}

test('Claude 原生事件逐个报告活动，跳过控制回包和过期事件且不改变重试用量状态', async (t) => {
  let hostActivity = 0
  let inputActivity = 0
  const deltas: string[] = []
  const usages: unknown[] = []
  const retries: unknown[][] = []
  let retryEnds = 0
  let progress = 0
  const { chat } = await claudeChat(t, { mode: 'activity', activity: () => hostActivity++ })
  await chat.send(
    inputOf('hello', {
      model: 'test-model',
      activity: () => inputActivity++,
      delta: (text) => deltas.push(text),
      progress: () => progress++,
      usage: (counts) => usages.push(counts),
      retry: (...args) => retries.push(args),
      retryEnd: () => retryEnds++
    })
  )
  assert.equal(inputActivity, 8)
  assert.equal(hostActivity, 0)
  assert.deepEqual(deltas, ['hello'])
  assert.deepEqual(retries, [[1, 3]])
  assert.equal(retryEnds, 0)
  assert.equal(progress, 1)
  assert.equal(usages.length, 1)
  await realWait(250)
  assert.equal(inputActivity, 8)
})

test('Claude 会话内设置 RPC 不受固定 15 秒计时器中断', async (t) => {
  const { chat, marker } = await claudeChat(t, { mode: 'delayed' })
  let activity = 0
  let done = false
  let failure: unknown
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const pending = chat
      .send(inputOf('hello', { model: 'test-model', effort: 'high', activity: () => activity++ }))
      .then(
        () => {
          done = true
        },
        (error) => {
          failure = error
          done = true
        }
      )
    await markerHas(marker, 'apply_flag_settings')
    t.mock.timers.tick(16000)
    await realWait(60)
    assert.equal(done, false)
    await pending
    assert.equal(failure, undefined)
    assert.equal(done, true)
    assert.equal(activity, 3)
  } finally {
    t.mock.timers.reset()
  }
})

test('Claude 设置等待中被取消时立即解除悬挂等待', async (t) => {
  const lost: (Fault | undefined)[] = []
  const { chat, marker } = await claudeChat(t, {
    mode: 'hold-control',
    lost: (reason) => lost.push(reason)
  })
  const controller = new AbortController()
  const pending = chat.send(
    inputOf('hello', { model: 'test-model', effort: 'high', signal: controller.signal })
  )
  await markerHas(marker, 'apply_flag_settings')
  controller.abort()
  await assert.rejects(pending, /取消/)
  assert.equal(lost.length, 0)
})

test('Claude 提交等待中被取消时结束进程并报告取消', async (t) => {
  const lost: (Fault | undefined)[] = []
  const { chat, marker } = await claudeChat(t, {
    mode: 'hold-init',
    lost: (reason) => lost.push(reason)
  })
  const controller = new AbortController()
  const pending = chat.send(inputOf('hello', { model: 'test-model', signal: controller.signal }))
  await markerHas(marker, 'user')
  controller.abort()
  await assert.rejects(pending, /取消/)
  await until(() => lost.length === 1)
  assert.equal(lost[0]?.code, 'CANCELLED')
})

function kiroFixture(
  t: TestContext,
  handler: (child: FakeChild, args: string[]) => void | Promise<void>
) {
  const calls: FakeChild[] = []
  const spawn: KiroSpawn = (_binary, args) => {
    const child = new FakeChild()
    calls.push(child)
    child.stdin.on('end', () => {
      void Promise.resolve()
        .then(() => handler(child, [...args]))
        .catch(() => child.finish(1))
    })
    return child as unknown as ReturnType<KiroSpawn>
  }
  const agent = createKiro(
    async () => {
      throw Error('run must not be called')
    },
    {
      spawn,
      binary: 'kiro-cli',
      environment: {
        PATH: '',
        SystemRoot: process.env.SystemRoot,
        windir: process.env.windir,
        KIRO_API_KEY: 'fixture-key'
      }
    }
  )
  const open = async (options: { activity?: () => void; lost?: (reason?: Fault) => void } = {}) => {
    const chat = await agent.open!(
      hostOf('example', { activity: options.activity, lost: options.lost, windows: true })
    )
    t.after(() => chat.close())
    return chat
  }
  return { calls, open }
}

const kiroStarted = (sessionId = 'session-1234') => ({
  type: 'runStarted',
  data: {
    engine: 'v3',
    workspaceTrust: { trust: 'trusted', source: 'flag' },
    modelId: 'example',
    sessionId
  }
})

test('Kiro 原生事件报告活动，覆盖隐藏、重复和已验证的工具事件', async (t) => {
  let hostActivity = 0
  let inputActivity = 0
  const deltas: string[] = []
  let progress = 0
  const f = kiroFixture(t, (child) => {
    child.line(kiroStarted())
    child.line({ type: 'workflowEvent', data: {} })
    child.line({
      type: 'sessionUpdate',
      data: {
        sessionId: 'session-1234',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一' } }
      }
    })
    child.line({
      type: 'sessionUpdate',
      data: {
        sessionId: 'session-1234',
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'u' } }
      }
    })
    child.line({
      type: 'sessionUpdate',
      data: {
        sessionId: 'session-1234',
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'u' } }
      }
    })
    child.line({
      type: 'sessionUpdate',
      data: {
        sessionId: 'session-1234',
        update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: '@bridge/read_file' }
      }
    })
    child.line({
      type: 'sessionUpdate',
      data: {
        sessionId: 'session-1234',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', title: '@bridge/read_file' }
      }
    })
    child.line({ jsonrpc: '2.0', method: '_kiro.status', params: {} })
    child.line({
      type: 'sessionUpdate',
      data: {
        sessionId: 'session-1234',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ' ' } }
      }
    })
    child.line({
      type: 'runFinished',
      data: { sessionId: 'session-1234', status: 'completed', stopReason: 'end_turn', finalText: '第一' }
    })
    child.finish(0)
  })
  const chat = await f.open({ activity: () => hostActivity++ })
  await chat.send(
    inputOf('hello', {
      model: 'example',
      activity: () => inputActivity++,
      delta: (text) => deltas.push(text),
      progress: () => progress++
    })
  )
  assert.equal(inputActivity, 10)
  assert.equal(hostActivity, 0)
  assert.deepEqual(deltas, ['第一'])
  assert.equal(progress, 0)
})

test('Kiro 未验证的工具事件和无关会话不计入活动', async (t) => {
  let activity = 0
  const blocked = kiroFixture(t, (child) => {
    child.line({
      type: 'sessionUpdate',
      data: {
        sessionId: 'session-1234',
        update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash' }
      }
    })
    child.finish(0)
  })
  const chat = await blocked.open()
  await assert.rejects(
    chat.send(inputOf('hello', { model: 'example', activity: () => activity++ })),
    /不允许的工具/
  )
  assert.equal(activity, 0)

  const mismatch = kiroFixture(t, (child) => {
    child.line(kiroStarted('session-1234'))
    child.line({
      type: 'runFinished',
      data: { sessionId: 'session-other', status: 'completed', stopReason: 'end_turn', finalText: 'x' }
    })
    child.finish(0)
  })
  const second = await mismatch.open()
  await assert.rejects(
    second.send(inputOf('hello', { model: 'example', activity: () => activity++ })),
    /模型或请求方式/
  )
  assert.equal(activity, 1)
})

test('Kiro 使用主机会话活动作为缺少每轮回调时的回退', async (t) => {
  let hostActivity = 0
  const f = kiroFixture(t, (child) => {
    child.line(kiroStarted())
    child.line({
      type: 'runFinished',
      data: { sessionId: 'session-1234', status: 'completed', stopReason: 'end_turn', finalText: 'ok' }
    })
    child.finish(0)
  })
  const chat = await f.open({ activity: () => hostActivity++ })
  await chat.send(inputOf('hello', { model: 'example' }))
  assert.equal(hostActivity, 2)
})

test('Kiro 活动中断时终止悬挂进程', async (t) => {
  const f = kiroFixture(t, () => {})
  const chat = await f.open()
  const controller = new AbortController()
  const pending = chat.send(inputOf('hello', { model: 'example', signal: controller.signal }))
  await until(() => f.calls.length === 1)
  controller.abort()
  await assert.rejects(pending, /取消/)
  assert.ok(f.calls[0].killed.includes('SIGKILL'))
})

function opencodeChat(
  t: TestContext,
  options: {
    activity?: () => void
    check?: (call: number, signal: AbortSignal) => Promise<void>
    usage?: (tokens: Record<string, unknown>) => {
      total: number
      input: number
      output: number
      cached: number
    }
    lost?: (reason?: Fault) => void
  } = {}
) {
  const root = tempDir(t, 'activity-opencode-')
  const contextRoot = join(root, 'context')
  mkdirSync(contextRoot)
  const calls: FakeChild[] = []
  let checks = 0
  const spawn = ((_binary: string, args: readonly string[]) => {
    const child = new FakeChild()
    if (args[0] === 'session') {
      setImmediate(() => child.finish(0))
      return child
    }
    calls.push(child)
    return child
  }) as unknown as NonNullable<ConstructorParameters<typeof OpenCodeChat>[1]['spawn']>
  const chat = new OpenCodeChat(
    hostOf('fixture/one', { activity: options.activity, lost: options.lost, windows: true }),
    {
      binary: 'opencode',
      context: () => ({ root: contextRoot, env: {} }),
      check: (_env, _model, _effort, { signal }) =>
        options.check?.(++checks, signal) ?? Promise.resolve(),
      usage: (tokens) =>
        options.usage?.(tokens) ?? {
          total: Number(tokens.total ?? 0),
          input: Number(tokens.input ?? 0),
          output: Number(tokens.output ?? 0),
          cached: 0
        },
      messages: { failed: '中心 OpenCode 未完成本次请求。', cancelled: 'OpenCode 请求已取消。' },
      spawn
    }
  )
  const open = async () => {
    await chat.start(hostOf('fixture/one', { windows: true }))
    t.after(() => chat.close())
    return chat
  }
  return { calls, open }
}

test('OpenCode 原生事件报告活动，覆盖隐藏、重复、用量和已验证工具，跳过无关会话', async (t) => {
  let hostActivity = 0
  let inputActivity = 0
  const deltas: string[] = []
  const usages: unknown[] = []
  let progress = 0
  const f = opencodeChat(t, { activity: () => hostActivity++ })
  const chat = await f.open()
  const pending = chat.send(
    inputOf('hello', {
      model: 'fixture/one',
      activity: () => inputActivity++,
      delta: (text) => deltas.push(text),
      progress: () => progress++,
      usage: (counts) => usages.push(counts)
    })
  )
  await until(() => f.calls.length === 1)
  const child = f.calls[0]
  child.line({ type: 'step_start', sessionID: 'ses_abc123', part: {} })
  child.line({ type: 'reasoning', sessionID: 'ses_abc123', part: { text: ' ' } })
  child.line({ type: 'text', sessionID: 'ses_abc123', part: { text: 'hi' } })
  child.line({ type: 'text', sessionID: 'ses_abc123', part: { text: 'hi' } })
  child.line({ type: 'tool_use', sessionID: 'ses_abc123', part: { tool: 'bridge_read_file' } })
  child.line({ type: 'step_start', sessionID: 'ses_other' })
  child.line({ type: 'text', sessionID: 'ses_other', part: { text: 'other' } })
  child.line({
    type: 'step_finish',
    sessionID: 'ses_abc123',
    part: { reason: 'stop', tokens: { input: 10, output: 5, total: 15 } }
  })
  child.finish(0)
  await pending
  assert.equal(inputActivity, 6)
  assert.equal(hostActivity, 0)
  assert.deepEqual(deltas, ['hi', 'hi'])
  assert.equal(progress, 0)
  assert.equal(usages.length, 1)
  assert.equal((usages[0] as { total: number }).total, 15)
})

test('OpenCode 未验证的工具调用不计入活动并立即中止', async (t) => {
  let activity = 0
  const f = opencodeChat(t)
  const chat = await f.open()
  const pending = chat.send(inputOf('hello', { model: 'fixture/one', activity: () => activity++ }))
  await until(() => f.calls.length === 1)
  f.calls[0].line({ type: 'tool_use', sessionID: 'ses_abc123', part: { tool: 'write' } })
  await assert.rejects(pending, /未完成本次请求/)
  assert.equal(activity, 0)
})

test('OpenCode 活动和设置核对等待可被取消或关闭中止', async (t) => {
  const blocked = opencodeChat(t, {
    check: async (call, signal) => {
      if (call === 1) return
      signal.throwIfAborted()
      await new Promise<void>((_, reject) =>
        signal.addEventListener('abort', () => reject(Error('核对已取消')), { once: true })
      )
    }
  })
  const slow = await blocked.open()
  const controller = new AbortController()
  const waiting = slow.send(
    inputOf('hello', { model: 'fixture/one', effort: 'high', signal: controller.signal })
  )
  await realWait(30)
  controller.abort()
  await assert.rejects(waiting, /取消/)
  assert.equal(blocked.calls.length, 0)

  const running = opencodeChat(t)
  const chat = await running.open()
  const runningController = new AbortController()
  const pending = chat.send(inputOf('hello', { model: 'fixture/one', signal: runningController.signal }))
  await until(() => running.calls.length === 1)
  runningController.abort()
  await assert.rejects(pending, /取消/)
  assert.ok(running.calls[0].killed.includes('SIGKILL'))
})

function hookedChat(
  t: TestContext,
  source: string,
  options: {
    activity?: () => void
    lost?: (reason?: Fault) => void
    reject?: (packet: Record<string, unknown>) => boolean
    tool?: Host['tool']
  } = {}
) {
  const dir = tempDir(t, 'activity-hook-dir-')
  const workspace = tempDir(t, 'activity-hook-work-')
  const content = 'fixture-profile'
  writeFileSync(join(dir, 'main.js'), content)
  const profile = {
    version: 'fixture',
    hashes: { 'main.js': createHash('sha256').update(content).digest('hex') },
    edits: {},
    blocked: ''
  }
  const packets: Record<string, unknown>[] = []
  const chat = new HookedChat(
    {
      ...hostOf('fixture', {
        activity: options.activity,
        lost: options.lost,
        windows: false,
        tool: options.tool
      }),
      workspace
    },
    {
      dir,
      profile,
      source,
      launch(_root, _cwd, script, _channel, input) {
        return {
          binary: process.execPath,
          args: ['--permission', '--allow-fs-read=' + dir, '--allow-fs-read=' + _root, script],
          env: { SystemRoot: process.env.SystemRoot, windir: process.env.windir, PATH: '' },
          prompt: input.text,
          packet(packet) {
            packets.push(packet)
            if (options.reject?.(packet)) throw Error('invalid packet')
          },
          finish() {}
        }
      }
    }
  )
  t.after(() => chat.close())
  return { chat, packets, dir, workspace }
}

const hookedLines = (lines: unknown[], exit = true) => `
connect().then(() => {
  const lines = ${JSON.stringify(lines)}
  const write = (value, done) => process.stdout.write(JSON.stringify(value) + '\\n', done)
  if (!${exit}) {
    for (const line of lines) write(line)
    setInterval(() => {}, 1000)
    return
  }
  for (let i = 0; i < lines.length - 1; i++) write(lines[i])
  write(lines[lines.length - 1], () => process.exit(0))
}).catch(stop)
process.stdin.resume()
`

test('原生 Cursor/DSH 共用入口逐个报告有效事件，拒绝无效事件和过期事件', async (t) => {
  let hostActivity = 0
  let inputActivity = 0
  const lines = [
    { type: 'system', subtype: 'init', model: 'm', session_id: 's1' },
    { type: 'thinking', subtype: 'delta', text: ' ' },
    { type: 'thinking', subtype: 'delta', text: ' ' },
    {
      type: 'usage',
      subtype: 'model_call',
      model_call_id: 'mc1',
      session_id: 's1',
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 }
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'ok',
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 }
    }
  ]
  const f = hookedChat(t, hookedLines(lines), { activity: () => hostActivity++ })
  await f.chat.send(inputOf('hello', { model: 'fixture', activity: () => inputActivity++ }))
  assert.equal(inputActivity, 6)
  assert.equal(hostActivity, 0)
  assert.equal(f.packets.length, 5)

  let fallback = 0
  const g = hookedChat(t, hookedLines(lines.slice(0, 1).concat(lines.at(-1)!)), {
    activity: () => fallback++
  })
  await g.chat.send(inputOf('hello', { model: 'fixture' }))
  assert.equal(fallback, 3)

  let invalidActivity = 0
  const h = hookedChat(t, hookedLines([lines[0], { type: 'bad' }, lines.at(-1)!]), {
    reject: (packet) => packet.type === 'bad'
  })
  await assert.rejects(
    h.chat.send(inputOf('hello', { model: 'fixture', activity: () => invalidActivity++ })),
    /原生会话已中断/
  )
  assert.equal(invalidActivity, 2)
})

test('原生 Cursor/DSH 就绪与验证后的工具回调续时', async (t) => {
  let activity = 0
  const tool: Host['tool'] = async () =>
    JSON.stringify({
      content: 'sample',
      totalLines: 1,
      sha256: 'a'.repeat(64),
      size: 6,
      truncated: false
    })
  const source = `
connect().then(async () => {
  await call('read', 'c1', 'fs.read', { path: 'a.txt' })
  const write = (value, done) => process.stdout.write(JSON.stringify(value) + '\\n', done)
  write({ type: 'system', subtype: 'init', model: 'm', session_id: 's1' })
  write({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }, () => process.exit(0))
}).catch(stop)
process.stdin.resume()
`
  const f = hookedChat(t, source, { activity: () => activity++, tool })
  await f.chat.send(inputOf('hello', { model: 'fixture' }))
  assert.equal(activity, 4)
})

test('原生 Cursor/DSH 活动中断时终止悬挂进程', async (t) => {
  let activity = 0
  const f = hookedChat(
    t,
    hookedLines([{ type: 'system', subtype: 'init', model: 'm', session_id: 's1' }], false),
    { activity: () => activity++ }
  )
  const controller = new AbortController()
  const pending = f.chat.send(inputOf('hello', { model: 'fixture', signal: controller.signal }))
  await until(() => f.packets.length === 1)
  assert.equal(activity, 2)
  controller.abort()
  await assert.rejects(pending, /取消/)
  assert.equal(activity, 2)
})
