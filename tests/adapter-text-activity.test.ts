import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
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
import { createTextApi } from '../src/agents/text-api.ts'
import type { TextAgent, WorkChat } from '../src/agents/types.ts'
import { useCli } from '../src/cli/active.ts'
import { versions } from '../src/cli/versions.ts'

type RunInput = Parameters<TextAgent['run']>[0]
type ChatInput = Parameters<WorkChat['send']>[0]

function temp(t: TestContext, prefix: string) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }))
  return root
}

function script(t: TestContext, root: string, name: string, source: string) {
  const file = join(root, name)
  writeFileSync(file, source)
  t.after(() => rm(file, { force: true }))
  return file
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

async function flush() {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin = new PassThrough()
  readonly killed: string[] = []
  private closed = false
  private closeEmitted = false
  prompt = ''

  constructor() {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      this.prompt += chunk.toString('utf8')
    })
  }

  line(value: unknown) {
    if (!this.closed) this.stdout.write(JSON.stringify(value) + '\n')
  }

  raw(text: string) {
    if (!this.closed) this.stdout.write(text)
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

test(
  'Claude 文本请求按有效输出刷新活动，无固定 180 秒计时器，显式取消仍生效',
  { timeout: 20000 },
  async (t) => {
    const root = temp(t, 'bridge-activity-claude-')
    const file = script(
      t,
      root,
      'claude-fixture.cjs',
      [
        'const args = process.argv.slice(2)',
        "if (args.includes('--version')) { console.log('" +
          versions.claude +
          " (Claude Code)'); process.exit(0) }",
        "if (args.includes('stream-json')) {",
        "  console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'bridge-claude-models', response: { models: [",
        "    { value: 'default', resolvedModel: 'claude-test-1', displayName: 'Default', supportsEffort: true, supportedEffortLevels: ['low', 'high'] }",
        '  ] } } }))',
        "  process.stdin.resume(); process.stdin.on('end', () => process.exit(0))",
        '  setTimeout(() => process.exit(0), 5000).unref()',
        '} else {',
        "  let input = ''",
        "  process.stdin.setEncoding('utf8')",
        "  process.stdin.on('data', (chunk) => (input += chunk))",
        "  process.stdin.on('end', () => {",
        "    if (input.includes('hang')) { setInterval(() => {}, 1000); return }",
        "    const requested = args[args.indexOf('--model') + 1]",
        "    const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1,",
        '      modelUsage: { [requested]: {} }, usage: { input_tokens: 1, output_tokens: 2 }, permission_denials: [] })',
        '    process.stdout.write(result.slice(0, 20))',
        "    setTimeout(() => process.stdout.write(result.slice(20) + '\\n'), 40)",
        '  })',
        '}'
      ].join('\n')
    )
    const agent = createClaude(
      { ...process.env, HOME: root, USERPROFILE: root, TEMP: root, TMP: root },
      { binary: process.execPath, prefixArgs: [file] }
    )
    const catalog = await agent.models()
    assert.equal(catalog.model, 'claude-test-1')
    let activity = 0
    const input: RunInput = {
      cwd: realpathSync.native(mkdtempSync(join(root, 'session-'))),
      model: catalog.model,
      effort: 'high',
      prompt: 'hello',
      signal: new AbortController().signal,
      activity: () => activity++
    }
    assert.equal(await agent.run(input), 'ok')
    assert.ok(activity >= 2, 'Claude 每个有效输出分片都应刷新活动')

    t.mock.timers.enable({ apis: ['setTimeout'] })
    const controller = new AbortController()
    let settled = false
    const pending = agent.run({
      cwd: realpathSync.native(mkdtempSync(join(root, 'session-'))),
      model: catalog.model,
      prompt: 'hang',
      signal: controller.signal
    })
    pending.then(
      () => (settled = true),
      () => (settled = true)
    )
    t.mock.timers.tick(180_001)
    await flush()
    assert.equal(settled, false, 'Claude 文本请求不再被固定 180 秒计时器结束')
    controller.abort()
    await assert.rejects(pending, /取消/)
  }
)

test('Kiro 文本请求只把中心信号交给命令，并按有效输出刷新活动', async (t) => {
  const activities: (() => void)[] = []
  const seen: AbortSignal[] = []
  const entered = deferred<AbortSignal>()
  let hang = false
  const agent = createKiro(async (args, _cwd, _env, signal, _stdin, activity) => {
    if (args[0] === '--version') return 'kiro-cli ' + versions.kiro
    if (args.includes('--list-models')) return JSON.stringify({ models: [{ model_id: 'example' }] })
    activities.push(activity!)
    seen.push(signal)
    if (hang) {
      entered.resolve(signal)
      return new Promise<string>((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })
      )
    }
    activity?.()
    activity?.()
    activity?.()
    return 'ok\n'
  })
  const controller = new AbortController()
  const input: RunInput = {
    model: 'example',
    prompt: 'hello',
    cwd: process.cwd(),
    signal: controller.signal,
    activity: () => {}
  }
  let calls = 0
  input.activity = () => calls++
  assert.equal(await agent.run(input), 'ok')
  assert.equal(calls, 3)
  assert.equal(activities.length, 1)
  assert.equal(seen[0], controller.signal, 'Kiro 不再叠加 180 秒超时信号')
  assert.equal(activities[0], input.activity)

  hang = true
  const cancel = new AbortController()
  const pending = agent.run({
    model: 'example',
    prompt: 'hang',
    cwd: process.cwd(),
    signal: cancel.signal
  })
  const signal = await entered.promise
  assert.equal(signal, cancel.signal)
  cancel.abort()
  await assert.rejects(pending, /取消/)
})

test('OpenCode 文本请求按有效事件刷新活动，无固定 180 秒计时器', { timeout: 20000 }, async (t) => {
  const modelOutput =
    'bridge-fixture/text-one\n' +
    JSON.stringify({
      id: 'text-one',
      providerID: 'bridge-fixture',
      capabilities: { input: { text: true }, output: { text: true } }
    }) +
    '\n'
  t.mock.timers.enable({ apis: ['setTimeout'] })
  function fixture(onRun: (child: FakeChild) => void, onStarted: () => void) {
    const spawn: OpenCodeSpawn = (_binary, args) => {
      const child = new FakeChild()
      if (args[0] === 'models') {
        setImmediate(() => {
          t.mock.timers.tick(15_001)
          child.raw(modelOutput)
          child.finish(0)
        })
      } else {
        onStarted()
        child.stdin.on('end', () => onRun(child))
      }
      return child as unknown as ReturnType<OpenCodeSpawn>
    }
    return createOpenCode(
      { SystemRoot: process.env.SystemRoot, windir: process.env.windir, PATH: '' },
      { spawn }
    )
  }
  const root = temp(t, 'bridge-activity-opencode-')
  useCli('opencode', {
    binary: realpathSync.native(process.execPath),
    version: versions.opencode,
    source: 'system'
  })
  t.after(() => useCli('opencode'))
  let activity = 0
  const normal = fixture(
    (child) => {
      child.line({ type: 'step_start' })
      child.line({ type: 'reasoning', part: { type: 'reasoning', text: 'hidden' } })
      child.line({ type: 'text', part: { type: 'text', text: 'ok' } })
      child.line({
        type: 'step_finish',
        part: { reason: 'stop', tokens: { input: 1, output: 2, total: 3 } }
      })
      child.finish(0)
    },
    () => {}
  )
  const input: RunInput = {
    cwd: realpathSync.native(mkdtempSync(join(root, 'normal-'))),
    model: 'bridge-fixture/text-one',
    prompt: 'hello',
    signal: new AbortController().signal,
    activity: () => activity++
  }
  assert.equal(await normal.run(input), 'ok')
  assert.equal(activity, 5) // 模型核对和四个会话事件
  const started = deferred<void>()
  const hang = fixture(
    () => {},
    () => started.resolve()
  )
  const controller = new AbortController()
  let settled = false
  const pending = hang.run({
    cwd: realpathSync.native(mkdtempSync(join(root, 'hang-'))),
    model: 'bridge-fixture/text-one',
    prompt: 'hang',
    signal: controller.signal
  })
  pending.then(
    () => (settled = true),
    () => (settled = true)
  )
  await started.promise
  t.mock.timers.tick(180_001)
  await flush()
  assert.equal(settled, false, 'OpenCode 文本请求不再被固定 180 秒计时器结束')
  controller.abort()
  await assert.rejects(pending, /取消/)
})

test('Pi 文本 RPC 每条有效事件都刷新活动，包括同值增量与无正文帧', { timeout: 20000 }, async (t) => {
  const root = temp(t, 'bridge-activity-pi-')
  const file = script(
    t,
    root,
    'pi-fixture.cjs',
    [
      "const readline = require('node:readline')",
      'const rl = readline.createInterface({ input: process.stdin })',
      "const out = (value) => process.stdout.write(JSON.stringify(value) + '\\n')",
      "const model = { provider: 'bridge-fixture', id: 'text-one', input: ['text'], reasoning: false }",
      "rl.on('line', (line) => {",
      '  let msg',
      '  try { msg = JSON.parse(line) } catch { return }',
      "  if (msg.type === 'get_state') {",
      "    out({ type: 'response', id: 'get_state', command: 'get_state', success: true, data: { model, thinkingLevel: 'off' } })",
      "  } else if (msg.type === 'get_available_models') {",
      "    out({ type: 'response', id: 'get_available_models', command: 'get_available_models', success: true, data: { models: [model] } })",
      "  } else if (msg.type === 'prompt') {",
      "    out({ type: 'response', id: 'prompt', command: 'prompt', success: true, data: { disposition: 'started' } })",
      "    if (String(msg.message).includes('hang')) { setInterval(() => {}, 1000); return }",
      "    out({ type:'message_end',message:{role:'assistant',provider:'bridge-fixture',model:'text-one',stopReason:'error'} })",
      "    out({ type:'auto_retry_start',attempt:2,maxAttempts:4 })",
      "    out({ type:'auto_retry_end' })",
      "    out({ type:'auto_compaction_start' })",
      "    out({ type:'auto_compaction_end' })",
      "    out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'o' } })",
      "    out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'o' } })",
      "    out({ type: 'message_end', message: { role: 'assistant', provider: 'bridge-fixture', model: 'text-one', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }], usage: { input: 1, output: 2, total: 3 } } })",
      "    out({ type: 'agent_settled', aborted: false })",
      '  }',
      '})'
    ].join('\n')
  )
  useCli('pi', {
    binary: realpathSync.native(process.execPath),
    entry: file,
    version: '0.0.0',
    source: 'system'
  })
  t.after(() => useCli('pi'))
  const agent = createPi({ ...process.env })
  let activity = 0
  const input: RunInput = {
    cwd: realpathSync.native(mkdtempSync(join(root, 'session-'))),
    model: 'bridge-fixture/text-one',
    prompt: 'hello',
    signal: new AbortController().signal,
    activity: () => activity++
  }
  const retries: unknown[] = []
  assert.equal(
    await agent.run({ ...input, retry: (...v) => retries.push(v), retryEnd: () => retries.push('end') }),
    'ok'
  )
  assert.deepEqual(retries, [[2, 4], 'end'])
  assert.equal(activity, 12, 'Pi 文本 RPC 的有效响应和事件都计入活动')

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = new AbortController()
  let settled = false
  const pending = agent.run({
    cwd: realpathSync.native(mkdtempSync(join(root, 'hang-'))),
    model: 'bridge-fixture/text-one',
    prompt: 'hang',
    signal: controller.signal
  })
  pending.then(
    () => (settled = true),
    () => (settled = true)
  )
  t.mock.timers.tick(180_001)
  await flush()
  assert.equal(settled, false, 'Pi 文本请求不再被固定 180 秒计时器结束')
  controller.abort()
  await assert.rejects(pending, /取消/)
})

test(
  'DSH 文本分支每条有效事件都刷新活动，无固定 180 秒计时器',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async (t) => {
    const root = temp(t, 'bridge-activity-dsh-')
    const cli = join(
      root,
      'Programs',
      'Comate',
      'resources',
      'app',
      'extensions',
      'baiducomate.comate',
      'dist',
      'zulu-cli'
    )
    mkdirSync(join(cli, 'bin'), { recursive: true })
    writeFileSync(
      join(cli, 'package.json'),
      JSON.stringify({ name: '@comate/zulu', version: dshProfile.version })
    )
    const zulu = join(cli, 'bin', 'zulu')
    writeFileSync(
      zulu,
      [
        'const args = process.argv.slice(2)',
        "if (args[0] === 'model' && args[1] === 'list') {",
        "  process.stdout.write('Deepseek V4.1 Flash  (deepseek-v4.1-flash_fixture)\\n')",
        '  process.exit(0)',
        '}',
        "if (args[0] === 'run') {",
        "  const prompt = args[args.indexOf('-q') + 1] || ''",
        "  if (prompt.includes('hang')) { setInterval(() => {}, 1000); return }",
        "  const model = args[args.indexOf('--model') + 1]",
        "  const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n')",
        "  emit({ type: 'partial-message-data' })",
        "  const snapshot = { type: 'conversation-messages', messages: [",
        "    { role: 'user', payload: { model: { modelId: model } } },",
        "    { role: 'assistant', id: 'a1', status: 'success', elements: [{ id: 'e1', type: 'TEXT', end: true, content: 'ok' }] }",
        '  ] }',
        '  emit(snapshot)',
        '  emit(snapshot)',
        "  emit({ type: 'conversation-status', conversationInfo: { status: 'Completed' } })",
        '}'
      ].join('\n')
    )
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      LOCALAPPDATA: root,
      ProgramFiles: root,
      'ProgramFiles(x86)': root,
      COMATE_AUTH_DIR: join(root, 'auth'),
      SystemRoot: process.env.SystemRoot,
      windir: process.env.windir
    }
    const agent = createDsh(environment)
    const catalog = await agent.models()
    assert.deepEqual(
      catalog.data.map((row) => row.model),
      ['deepseek-v4.1-flash_fixture']
    )
    let activity = 0
    const input: RunInput = {
      cwd: realpathSync.native(mkdtempSync(join(root, 'session-'))),
      model: 'deepseek-v4.1-flash_fixture',
      prompt: 'hello',
      signal: new AbortController().signal,
      activity: () => activity++
    }
    assert.equal(await agent.run(input), 'ok')
    assert.equal(activity, 4, 'DSH 文本分支的有效快照和无正文事件都计入活动')

    t.mock.timers.enable({ apis: ['setTimeout'] })
    const controller = new AbortController()
    let settled = false
    const pending = agent.run({
      cwd: realpathSync.native(mkdtempSync(join(root, 'hang-'))),
      model: 'deepseek-v4.1-flash_fixture',
      prompt: 'hang',
      signal: controller.signal
    })
    pending.then(
      () => (settled = true),
      () => (settled = true)
    )
    t.mock.timers.tick(180_001)
    await flush()
    assert.equal(settled, false, 'DSH 文本请求不再被固定 180 秒计时器结束')
    controller.abort()
    await assert.rejects(pending, /取消/)
  }
)

test(
  'Cursor 文本请求按有效流事件刷新活动，并保留显式取消',
  { skip: process.platform !== 'win32', timeout: 30000 },
  async (t) => {
    const root = temp(t, 'bridge-activity-cursor-')
    const app = join(root, 'cursor-agent')
    const runtime = join(app, 'versions', cursorProfile.version)
    mkdirSync(runtime, { recursive: true })
    const node = realpathSync.native(process.execPath)
    const binary = join(runtime, 'node.exe')
    writeFileSync(binary, '')
    writeFileSync(
      join(runtime, 'fixture.cjs'),
      [
        'const { readFileSync } = require("node:fs")',
        'const args = process.argv.slice(2)',
        "if (args.includes('--version')) { console.log('" +
          cursorProfile.version +
          "'); process.exit(0) }",
        "if (args.includes('--list-models')) { console.log('composer-2.5 - Composer 2.5'); process.exit(0) }",
        "const text = readFileSync(0, 'utf8').replace(/\\r?\\n$/, '')",
        'const emit = (value) => console.log(JSON.stringify(value))',
        "emit({ type: 'system', subtype: 'init', model: 'Composer 2.5', session_id:'demo' })",
        "emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })",
        "if (text.includes('hang')) { setInterval(() => {}, 1000); return }",
        "emit({ type: 'connection', subtype:'reconnecting', attempt:1,session_id:'demo' })",
        "emit({ type:'connection', subtype:'reconnected', session_id:'demo' })",
        "emit({ type:'retry', subtype:'starting', attempt:2, is_resume:true, session_id:'demo' })",
        "emit({ type:'retry', subtype:'resuming', attempt:2, checkpoint_turn_count:1, session_id:'demo' })",
        "emit({ type: 'thinking', subtype: 'delta' })",
        "emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '部分' }] } })",
        "emit({ type: 'result', subtype: 'success', is_error: false, result: '测试成功' })"
      ].join('\n')
    )
    const entry = join(app, 'agent-orca.cmd')
    writeFileSync(
      entry,
      [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        '"' + node + '" "%~dp0versions\\' + cursorProfile.version + '\\fixture.cjs" %*',
        'exit /b %errorlevel%',
        ''
      ].join('\r\n')
    )
    const system = process.env.SystemRoot!
    const environment: NodeJS.ProcessEnv = {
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
    }
    const agent = createCursor(environment)
    const catalog = await agent.models()
    assert.equal(catalog.model, 'composer-2.5')
    let activity = 0
    const input: RunInput = {
      cwd: realpathSync.native(mkdtempSync(join(root, 'session-'))),
      model: 'composer-2.5',
      prompt: 'hello',
      signal: new AbortController().signal,
      activity: () => activity++
    }
    const retries: unknown[] = []
    assert.equal(
      await agent.run({
        ...input,
        retry: (...v) => retries.push(v),
        retryEnd: () => retries.push('end')
      }),
      '测试成功'
    )
    assert.deepEqual(retries, [[1], 'end', [2], 'end'])
    assert.equal(activity, 9, 'Cursor 每个有效原生事件都应刷新活动')

    const controller = new AbortController()
    const pending = agent.run({
      cwd: realpathSync.native(mkdtempSync(join(root, 'hang-'))),
      model: 'composer-2.5',
      prompt: 'hang',
      signal: controller.signal
    })
    controller.abort()
    await assert.rejects(pending, /取消/)
  }
)

for (const id of ['gemini', 'kimi'] as const) {
  test(id + ' 直连 API 将收头与读包转发为活动，且不叠加固定超时信号', async () => {
    const gemini = id === 'gemini'
    const model = gemini ? 'gemini-example' : 'kimi-example'
    const response = gemini
      ? { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'ok' }] } }] }
      : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }
    let received: AbortSignal | undefined
    let activity = 0
    const agent = createTextApi(
      id,
      { GEMINI_API_KEY: 'fixture-key', MOONSHOT_API_KEY: 'fixture-key' },
      async (_url, _headers, signal, _body, report) => {
        received = signal
        report?.()
        report?.()
        return response
      }
    )
    const controller = new AbortController()
    const input: RunInput = {
      model,
      prompt: 'hello',
      cwd: process.cwd(),
      signal: controller.signal,
      activity: () => activity++
    }
    assert.equal(await agent.run(input), 'ok')
    assert.equal(activity, 2)
    assert.equal(received, controller.signal, '直连 API 文本请求不再叠加 180 秒超时信号')

    const waiting = deferred<AbortSignal>()
    const blocked = createTextApi(
      id,
      { GEMINI_API_KEY: 'fixture-key', MOONSHOT_API_KEY: 'fixture-key' },
      (_url, _headers, signal) => {
        waiting.resolve(signal)
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })
        )
      }
    )
    const cancel = new AbortController()
    const pending = blocked.run({ model, prompt: 'hang', cwd: process.cwd(), signal: cancel.signal })
    const signal = await waiting.promise
    assert.equal(signal, cancel.signal)
    cancel.abort()
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal((error as { diagnostic?: string }).diagnostic, 'CANCELLED')
      return true
    })
  })

  test(id + ' 直连 API 会话把收头与读包活动传回 WorkChat.send 输入', async () => {
    const gemini = id === 'gemini'
    const model = gemini ? 'gemini-example' : 'kimi-example'
    const response = gemini
      ? { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'ok' }] } }] }
      : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }
    let seenSignal: AbortSignal | undefined
    const agent = createTextApi(
      id,
      { GEMINI_API_KEY: 'fixture-key', MOONSHOT_API_KEY: 'fixture-key' },
      async (_url, _headers, signal, _body, report) => {
        seenSignal = signal
        report?.()
        report?.()
        return response
      }
    )
    const chat = await agent.open!({
      model,
      windows: true,
      tool: async () => '',
      lost: () => {}
    })
    const controller = new AbortController()
    const deltas: string[] = []
    let activity = 0
    const input: ChatInput = {
      model,
      text: 'hello',
      signal: controller.signal,
      delta: (text) => deltas.push(text),
      activity: () => activity++
    }
    await chat.send(input)
    assert.equal(deltas.join(''), 'ok')
    assert.equal(activity, 2)
    assert.ok(seenSignal)
    assert.equal(seenSignal!.aborted, false)
    controller.abort()
    assert.equal(seenSignal!.aborted, true, '会话请求只随中心信号取消')
    chat.close()

    const waiting = deferred<AbortSignal>()
    let aborted = false
    const blocked = createTextApi(
      id,
      { GEMINI_API_KEY: 'fixture-key', MOONSHOT_API_KEY: 'fixture-key' },
      (_url, _headers, signal) => {
        waiting.resolve(signal)
        return new Promise((_resolve, reject) =>
          signal.addEventListener(
            'abort',
            () => {
              aborted = true
              reject(Error('aborted'))
            },
            { once: true }
          )
        )
      }
    )
    const blockedChat = await blocked.open!({
      model,
      windows: true,
      tool: async () => '',
      lost: () => {}
    })
    const cancel = new AbortController()
    const pending = blockedChat.send({ model, text: 'hang', signal: cancel.signal, delta: () => {} })
    await waiting.promise
    cancel.abort()
    await assert.rejects(pending)
    assert.equal(aborted, true)
    blockedChat.close()
  })
}
