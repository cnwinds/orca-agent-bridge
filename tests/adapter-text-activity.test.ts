// 文本通道长时间没有输出时不结束请求，只由取消信号停止。上游重试如实上报。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { createClaude } from '../src/agents/claude.ts'
import { createCursor } from '../src/agents/cursor.ts'
import { createDsh } from '../src/agents/dsh.ts'
import { cursorProfile, dshProfile } from '../src/agents/hooked/profiles.ts'
import { createKiro } from '../src/agents/kiro.ts'
import { createOpenCode, type OpenCodeSpawn } from '../src/agents/opencode.ts'
import { createPi } from '../src/agents/pi.ts'
import { TextSession } from '../src/agents/session.ts'
import { createTextApi } from '../src/agents/text-api.ts'
import type { TextAgent, WorkChat } from '../src/agents/types.ts'
import { useCli } from '../src/cli/active.ts'
import { versions } from '../src/cli/versions.ts'
import type { CodexEvent } from '../src/core/api.ts'

const realSetTimeout = globalThis.setTimeout
const silence = 31 * 60_000
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

function temp(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-text-')))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }))
  return root
}

function request(t: TestContext, model: string, prompt = 'hello') {
  return { cwd: temp(t), model, prompt, signal: new AbortController().signal }
}

// 提示词是 hang 加文件路径时，假命令写出该文件并一直等待。
const hangSource = `
const hang = (text) => {
  const at = text.indexOf('hang ')
  if (at < 0) return false
  require('node:fs').writeFileSync(text.slice(at + 5).trim(), '')
  setInterval(() => {}, 1000)
  return true
}
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
`

// 请求已经交给上游后，模拟时钟前进 31 分钟仍在等待，取消后才结束。返回所用的取消信号。
async function quiet(t: TestContext, agent: TextAgent, model: string) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const cwd = temp(t)
  const marker = join(cwd, 'started')
  const controller = new AbortController()
  let settled = false
  const pending = agent
    .run({ cwd, model, prompt: 'hang ' + marker, signal: controller.signal })
    .finally(() => (settled = true))
  pending.catch(() => {})
  for (let i = 0; i < 500 && !existsSync(marker) && !settled; i++)
    await new Promise((resolve) => realSetTimeout(resolve, 10))
  assert.ok(existsSync(marker))
  t.mock.timers.tick(silence)
  await flush()
  assert.equal(settled, false)
  controller.abort()
  await assert.rejects(pending, { message: /取消/, diagnostic: 'CANCELLED' })
  t.mock.timers.reset()
  return controller.signal
}
const hangPath = (text: string) => /hang (.+)/.exec(text)?.[1]
const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) =>
    signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })
  )

test('Claude 文本请求长时间没有输出也不结束', { timeout: 20000 }, async (t) => {
  const root = temp(t)
  const file = join(root, 'claude-fixture.cjs')
  writeFileSync(
    file,
    `${hangSource}
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('${versions.claude} (Claude Code)')
  process.exit(0)
}
if (args.includes('stream-json')) {
  const model = { value: 'default', resolvedModel: 'claude-test-1', displayName: 'Default' }
  emit({
    type: 'control_response',
    response: { subtype: 'success', request_id: 'bridge-claude-models', response: { models: [model] } }
  })
  process.stdin.resume()
} else {
  const text = require('node:fs').readFileSync(0, 'utf8')
  if (!hang(text))
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'ok',
      num_turns: 1,
      modelUsage: { [args[args.indexOf('--model') + 1]]: {} },
      permission_denials: []
    })
}
`
  )
  const agent = createClaude(
    { ...process.env, HOME: root, USERPROFILE: root, TEMP: root, TMP: root },
    { binary: process.execPath, prefixArgs: [file] }
  )
  const { model } = await agent.models()
  assert.equal(model, 'claude-test-1')
  assert.equal(await agent.run(request(t, model)), 'ok')
  await quiet(t, agent, model)
})

test('Kiro 文本请求长时间没有输出也不结束', async (t) => {
  let seen: AbortSignal | undefined
  const agent = createKiro(async (args, _cwd, _env, signal, stdin = '') => {
    seen = signal
    if (args[0] === '--version') return 'kiro-cli ' + versions.kiro
    const marker = hangPath(stdin)
    if (!marker) return 'ok\n'
    writeFileSync(marker, '')
    return untilAborted(signal)
  })
  assert.equal(await agent.run(request(t, 'example')), 'ok')
  assert.equal(await quiet(t, agent, 'example'), seen, '不叠加超时信号')
})

const fixtureModel = 'bridge-fixture/text-one'
// loading 在返回模型列表前调用。
function openCodeFixture(t: TestContext, loading = () => {}) {
  const info = {
    id: 'text-one',
    providerID: 'bridge-fixture',
    capabilities: { input: { text: true }, output: { text: true } }
  }
  const spawn = (_binary: string, args: readonly string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: () => finish(null)
    })
    const finish = (code: number | null, text = '') => {
      child.stdout.end(text, () => child.emit('close', code))
      return true
    }
    if (args[0] === 'models')
      setImmediate(() => {
        loading()
        finish(0, fixtureModel + '\n' + JSON.stringify(info) + '\n')
      })
    else
      child.stdin.on('data', (data) => {
        const marker = hangPath(String(data))
        if (marker) return writeFileSync(marker, '')
        const lines = [
          { type: 'step_start' },
          { type: 'reasoning', part: { type: 'reasoning', text: 'hidden' } },
          { type: 'text', part: { type: 'text', text: 'ok' } },
          { type: 'step_finish', part: { reason: 'stop', tokens: { input: 1, output: 2, total: 3 } } }
        ]
        const bad = String(data) === 'bad-line' ? '{"type":"te\n' : ''
        finish(0, bad + lines.map((line) => JSON.stringify(line) + '\n').join(''))
      })
    return child
  }
  useCli('opencode', {
    binary: realpathSync.native(process.execPath),
    version: versions.opencode,
    source: 'system'
  })
  t.after(() => useCli('opencode'))
  return createOpenCode(
    { SystemRoot: process.env.SystemRoot, windir: process.env.windir, PATH: '' },
    { spawn: spawn as unknown as OpenCodeSpawn }
  )
}

test('OpenCode 核对模型和文本请求长时间没有输出也不结束', async (t) => {
  const agent = openCodeFixture(t, () => t.mock.timers.tick(silence))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.equal(await agent.run(request(t, fixtureModel)), 'ok')
  t.mock.timers.reset()
  await quiet(t, agent, fixtureModel)
})

function piFixture(t: TestContext) {
  const file = join(temp(t), 'pi-fixture.cjs')
  writeFileSync(
    file,
    `${hangSource}
const model = { provider: 'bridge-fixture', id: 'text-one', input: ['text'], reasoning: false }
const reply = (id, data) => emit({ type: 'response', id, command: id, success: true, data })
const answer = (stopReason, extra) =>
  emit({
    type: 'message_end',
    message: { role: 'assistant', provider: 'bridge-fixture', model: 'text-one', stopReason, ...extra }
  })
require('node:readline')
  .createInterface({ input: process.stdin })
  .on('line', (line) => {
    const { type, message } = JSON.parse(line)
    if (type === 'get_state') return reply(type, { model, thinkingLevel: 'off' })
    if (type === 'get_available_models') return reply(type, { models: [model] })
    reply(type, { disposition: 'started' })
    if (hang(message)) return
    if (message === 'bad-line') console.log('{"type":"message')
    answer('error')
    emit({ type: 'auto_retry_start', attempt: 2, maxAttempts: 4 })
    emit({ type: 'auto_retry_end' })
    answer('stop', { content: [{ type: 'text', text: 'ok' }] })
    emit({ type: 'agent_settled', aborted: false })
  })
`
  )
  useCli('pi', {
    binary: realpathSync.native(process.execPath),
    entry: file,
    version: '0.0.0',
    source: 'system'
  })
  t.after(() => useCli('pi'))
  return createPi({ ...process.env })
}

test('Pi 文本请求如实上报重试次数，长时间没有输出也不结束', { timeout: 20000 }, async (t) => {
  const agent = piFixture(t)
  const retries: unknown[] = []
  const text = await agent.run({
    ...request(t, fixtureModel),
    retry: (...counts) => retries.push(counts),
    retryEnd: () => retries.push('end')
  })
  assert.equal(text, 'ok')
  assert.deepEqual(retries, [[2, 4], 'end'])
  await quiet(t, agent, fixtureModel)
})

const dshModel = 'deepseek-v4.1-flash_fixture'
function dshFixture(t: TestContext) {
  const root = temp(t)
  const cli = join(root, 'Programs/Comate/resources/app/extensions/baiducomate.comate/dist/zulu-cli')
  mkdirSync(join(cli, 'bin'), { recursive: true })
  writeFileSync(
    join(cli, 'package.json'),
    JSON.stringify({ name: '@comate/zulu', version: dshProfile.version })
  )
  writeFileSync(
    join(cli, 'bin/zulu'),
    `${hangSource}
const args = process.argv.slice(2)
if (args[0] === 'model') {
  console.log('Deepseek V4.1 Flash  (${dshModel})')
  process.exit(0)
}
const prompt = args[args.indexOf('-q') + 1]
if (!hang(prompt)) {
  emit({ type: 'partial-message-data' })
  if (prompt === 'bad-line') console.log('{"type":"conversation')
  const elements = [{ id: 'e1', type: 'TEXT', end: true, content: 'ok' }]
  const snapshot = {
    type: 'conversation-messages',
    messages: [
      { role: 'user', payload: { model: { modelId: args[args.indexOf('--model') + 1] } } },
      { role: 'assistant', id: 'a1', status: 'success', elements }
    ]
  }
  emit(snapshot)
  emit(snapshot)
  emit({ type: 'conversation-status', conversationInfo: { status: 'Completed' } })
}
`
  )
  return createDsh({
    ...process.env,
    LOCALAPPDATA: root,
    ProgramFiles: root,
    'ProgramFiles(x86)': root,
    COMATE_AUTH_DIR: join(root, 'auth')
  })
}
const windows = {
  skip: process.platform !== 'win32' && '仅 Windows 可指定安装目录',
  timeout: 30000
}

test('DSH 文本请求长时间没有输出也不结束', windows, async (t) => {
  const agent = dshFixture(t)
  assert.equal((await agent.models()).data[0].model, dshModel)
  assert.equal(await agent.run(request(t, dshModel)), 'ok')
  await quiet(t, agent, dshModel)
})

for (const [name, model, fixture, skip] of [
  ['Pi', fixtureModel, piFixture, false],
  ['OpenCode', fixtureModel, openCodeFixture, false],
  ['DSH', dshModel, dshFixture, windows.skip]
] as const)
  test(name + ' 文本请求夹一行坏数据后仍完成', { skip, timeout: 30000 }, async (t) => {
    const agent = fixture(t)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await agent.models()
    assert.equal(await agent.run(request(t, model, 'bad-line')), 'ok')
  })
test('Cursor 文本请求如实上报重试次数，长时间没有输出也不结束', windows, async (t) => {
  const root = temp(t)
  const app = join(root, 'cursor-agent')
  const runtime = join(app, 'versions', cursorProfile.version)
  mkdirSync(runtime, { recursive: true })
  const node = realpathSync.native(process.execPath)
  writeFileSync(join(runtime, 'node.exe'), '')
  writeFileSync(
    join(runtime, 'fixture.cjs'),
    `${hangSource}
const args = process.argv.slice(2)
if (args.includes('--version')) console.log('${cursorProfile.version}')
else if (args.includes('--list-models')) console.log('composer-2.5 - Composer 2.5')
else {
  const text = require('node:fs').readFileSync(0, 'utf8')
  emit({ type: 'system', subtype: 'init', model: 'Composer 2.5' })
  if (!hang(text)) {
    emit({ type: 'connection', subtype: 'reconnecting', attempt: 1 })
    emit({ type: 'connection', subtype: 'reconnected' })
    emit({ type: 'retry', subtype: 'starting', attempt: 2, is_resume: true })
    emit({ type: 'retry', subtype: 'resuming', attempt: 2, checkpoint_turn_count: 1 })
    emit({ type: 'result', subtype: 'success', is_error: false, result: '测试成功' })
  }
}
`
  )
  writeFileSync(
    join(app, 'agent-orca.cmd'),
    [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      '"' + node + '" "%~dp0versions\\' + cursorProfile.version + '\\fixture.cjs" %*',
      'exit /b %errorlevel%',
      ''
    ].join('\r\n')
  )
  const system = process.env.SystemRoot!
  const agent = createCursor({
    LOCALAPPDATA: root,
    USERPROFILE: root,
    HOME: root,
    APPDATA: root,
    TEMP: root,
    TMP: root,
    SystemRoot: system,
    windir: system,
    ComSpec: join(system, 'System32', 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PATH: join(system, 'System32') + ';' + dirname(node)
  })
  const { model } = await agent.models()
  assert.equal(model, 'composer-2.5')
  const retries: unknown[] = []
  const text = await agent.run({
    ...request(t, model),
    retry: (...counts) => retries.push(counts),
    retryEnd: () => retries.push('end')
  })
  assert.equal(text, '测试成功')
  assert.deepEqual(retries, [[1], 'end', [2], 'end'])
  await quiet(t, agent, model)
})

for (const id of ['gemini', 'kimi'] as const) {
  const gemini = id === 'gemini'
  const model = gemini ? 'gemini-example' : 'kimi-example'
  const response = gemini
    ? { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'ok' }] } }] }
    : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }
  const env = { GEMINI_API_KEY: 'fixture-key', MOONSHOT_API_KEY: 'fixture-key' }

  test(id + ' 直连 API 文本请求长时间没有响应也不结束', async (t) => {
    let seen: AbortSignal | undefined
    const agent = createTextApi(id, env, async (_url, _headers, signal, body) => {
      seen = signal
      const marker = /hang ([^"]+)/.exec(JSON.stringify(body))?.[1]
      if (!marker) return response
      writeFileSync(JSON.parse('"' + marker + '"'), '')
      return untilAborted(signal)
    })
    assert.equal(await agent.run(request(t, model)), 'ok')
    assert.equal(await quiet(t, agent, model), seen, '不叠加超时信号')
  })

  test(id + ' 直连 API 会话长时间没有响应也不结束，取消后可继续', async (t) => {
    let respond: ((value: unknown) => void) | undefined
    const agent = createTextApi(id, env, (_url, _headers, signal) =>
      Promise.race([
        untilAborted(signal),
        new Promise((resolve) => {
          respond = resolve
        })
      ])
    )
    const chat = await agent.open!({
      model,
      windows: true,
      tool: async () => '',
      lost: () => assert.fail('会话不应断开')
    })
    t.after(() => chat.close())
    t.mock.timers.enable({ apis: ['setTimeout'] })
    for (const cancel of [false, true, false]) {
      const controller = new AbortController()
      let text = ''
      let settled = false
      const pending = chat
        .send({ model, text: 'hello', signal: controller.signal, delta: (part) => (text += part) })
        .finally(() => (settled = true))
      pending.catch(() => {})
      await flush()
      t.mock.timers.tick(silence)
      await flush()
      assert.equal(settled, false)
      if (cancel) {
        controller.abort()
        await assert.rejects(pending)
      } else {
        respond!(response)
        await pending
        assert.equal(text, 'ok')
      }
    }
  })
}

test('会话等待模型超过 30 分钟只显示等待状态，收到答复后正常完成并可继续', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const native of [false, true]) {
    let respond!: (text: string) => void
    const reply = () =>
      new Promise<string>((resolve) => {
        respond = resolve
      })
    const chat: WorkChat = {
      send: async ({ delta }) => delta(await reply()),
      close() {}
    }
    const events: CodexEvent[] = []
    const fatal: string[] = []
    const catalog = {
      data: [{ model: 'one', displayName: 'One', isDefault: true, supportedReasoningEfforts: [] }],
      model: 'one'
    }
    const session = new TextSession({
      adapter: {
        id: 'test',
        name: 'Test',
        models: async () => catalog,
        run: reply,
        ...(native && { open: async () => chat })
      },
      catalog,
      model: 'one',
      fullAccess: false,
      windows: true,
      emit: (event) => events.push(event),
      fatal: (message) => fatal.push(message),
      tool: () => assert.fail('本用例不应调用工作机')
    })
    t.after(() => session.close())
    await session.start()
    for (const turn of ['first', 'second']) {
      events.length = 0
      const pending = session.send('你好', undefined, undefined, { responseWait: true }, turn)
      await flush()
      t.mock.timers.tick(silence)
      await flush()
      assert.deepEqual(
        events.map((event) => event.type === 'responseWait' && event.phase),
        ['waiting']
      )
      respond('答复')
      await pending
      assert.deepEqual(events.at(-1), { type: 'complete', text: '答复' })
    }
    assert.deepEqual(fatal, [])
  }
})
