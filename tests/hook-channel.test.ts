import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HookedChat } from '../src/agents/hooked/chat.ts'
import { HookUnavailable } from '../src/agents/types.ts'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { cursorEvents } from '../src/agents/hooked/cursor-events.ts'
import { HookChannel, WorkFiles, type Dispatch } from '../src/agents/hooked/channel.ts'
import type { Host } from '../src/agents/process-chat.ts'
import { Diagnostics, sanitize, type Trace } from '../src/core/diagnostics.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'

const digest = 'a'.repeat(64)
function diagnostics(t: TestContext) {
  const d = new Diagnostics(new DiagnosticStore(undefined, sanitize))
  t.after(() => d.close())
  const begin = () => d.begin('center', 'stream', { agent: 'cursor', fullAccess: true })
  const rows = async (trace?: Trace) => (await d.query(trace ? { ref: trace.ref } : {}, [])).rows
  return { begin, rows }
}
async function setup(
  t: TestContext,
  options: { hold?: boolean; dispatch?: Dispatch; trace?: Trace } = {}
) {
  const state = { sent: 0, failed: 0, running: 0, most: 0 }
  const calls: unknown[] = []
  let started!: () => void
  const firstCall = new Promise<void>((resolve) => {
    started = resolve
  })
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  t.after(release)
  const host: Host = {
    workspace: 'D:\\project',
    windows: true,
    model: 'demo',
    trace: () => options.trace,
    lost() {},
    async tool(name, args) {
      state.most = Math.max(state.most, ++state.running)
      calls.push([name, args])
      started()
      await (options.hold ? hold : wait(10))
      state.running--
      return JSON.stringify(name === 'fs.read' ? { sha256: digest, content: 'hello' } : { size: 1 })
    }
  }
  const identity = { version: '1', hashes: { 'a.js': 'demo' } }
  const channel = new HookChannel(
    host,
    new WorkFiles(host),
    identity,
    () => state.failed++,
    options.dispatch
  )
  t.after(() => channel.close())
  const { url, challenge } = JSON.parse(await channel.listen())
  channel.onReady(() => state.sent++)
  const post = async (data: object | string, { headers = {}, signal }: RequestInit = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof data === 'string' ? data : JSON.stringify(data),
      signal
    })
  const hello = { type: 'hello', ...identity, challenge }
  return { state, calls, channel, post, hello, firstCall, release }
}
async function active(t: TestContext, options?: Parameters<typeof setup>[1]) {
  const s = await setup(t, options)
  const { ready } = await (await s.post(s.hello)).json()
  await s.post({ type: 'ready', ready })
  const call = async (name: string, id: string, op: string, args: object = {}, init?: RequestInit) =>
    (await s.post({ type: 'call', name, id, op, args }, init)).json()
  return { ...s, call }
}

test('后台命令答复拒绝并记入诊断，不转发，同一编号改为前台执行仍可转发', async (t) => {
  const d = diagnostics(t)
  const { channel, calls, call, state } = await active(t, { trace: d.begin() })
  assert.deepEqual(await call('shell', 'local-only', 'deny-background'), { error: 'rejected' })
  assert.deepEqual(calls, [])
  channel.confirm('shell', 'local-only')
  const rows = await d.rows()
  assert.deepEqual(
    rows.map((row) => [row.code, row.toolReason]),
    [['TOOL_DENIED', 'blocked_background']]
  )
  assert.ok(!JSON.stringify(rows).includes('local-only'))
  assert.deepEqual(await call('shell', 'local-only', 'shell', { command: 'echo hi' }), { size: 1 })
  assert.equal(calls.length, 1)
  assert.equal(state.failed, 0)
})

test('完成通知对不上转发记录时只记入诊断，在途调用照常返回', async (t) => {
  const d = diagnostics(t)
  const { channel, call, firstCall, release, state } = await active(t, {
    hold: true,
    trace: d.begin()
  })
  const pending = call('shell', 'pending', 'shell')
  await firstCall
  channel.confirm('shell', 'pending')
  release()
  assert.deepEqual(await pending, { size: 1 })
  channel.confirm('shell', 'pending')
  const rows = await d.rows()
  assert.deepEqual(
    rows.map((row) => [row.code, row.tool, row.toolReason, row.confirmed]),
    [['TOOL_RECEIPT_MISSING', 'shell', 'missing_receipt', false]]
  )
  assert.equal(state.failed, 0)
})
test('握手标识、指纹、版本、重复和未就绪调用都不能交付用户输入', async (t) => {
  for (const bad of [{ challenge: 'x' }, { hashes: {} }, { version: 'bad' }, { type: 'call' }, {}]) {
    const { post, state, hello } = await setup(t)
    assert.equal((await post(hello, { headers: { origin: 'https://invalid.test' } })).status, 403)
    if (!Object.keys(bad).length) await post(hello)
    await assert.rejects(post({ ...hello, ...bad }))
    assert.equal(state.sent, 0)
    assert.equal(state.failed, 1)
  }
})
test('回环按顺序执行并绑定摘要，关闭后端口立即失效', async (t) => {
  const { post, state, calls, channel, hello, firstCall, call } = await active(t)
  assert.equal(state.sent, 1)
  const path = 'D:/project/file.txt'
  const read = call('read', '1', 'fs.read', { path })
  await firstCall
  const write = call('write', '2', 'fs.write', { path: 'file.txt', content: 'y' })
  assert.equal((await read).content, 'hello')
  assert.equal((await write).size, 1)
  assert.equal(state.most, 1)
  assert.deepEqual(calls, [
    ['fs.read', { path }],
    ['fs.write', { path: 'file.txt', content: 'y', sha256: digest }]
  ])
  channel.close()
  await assert.rejects(post(hello))
})

test('Cursor 重复请求同一修改只执行一次，空编号和跨工具同编号照常转发，编辑可先读后写', async (t) => {
  const d = diagnostics(t)
  const { state, calls, channel, call } = await active(t, { trace: d.begin() })
  for (const id of ['', ' ', 'same', 'same'])
    assert.deepEqual(await call('shell', id, 'shell', { command: 'echo hi' }), { size: 1 })
  assert.equal((await call('read', 'same', 'fs.read', { path: 'a.txt' })).content, 'hello')
  assert.deepEqual(await call('write', 'same', 'fs.write', { path: 'a.txt', content: 'y' }), { size: 1 })
  channel.confirm('write', 'same')
  assert.equal(calls.length, 5)
  assert.deepEqual(calls.slice(3), [
    ['fs.read', { path: 'a.txt' }],
    ['fs.write', { path: 'a.txt', content: 'y', sha256: digest }]
  ])
  // 内容不同是另一次修改。读取总是返回当前内容。
  await call('shell', 'same', 'shell', { command: 'echo other' })
  for (let i = 0; i < 2; i++) await call('read', 'same', 'fs.read', { path: 'a.txt' })
  assert.equal(calls.length, 8)
  assert.equal(state.failed, 0)
  assert.deepEqual(await d.rows(), [])
})

test('就绪后的无效请求只让该请求出错，其他调用不受影响', async (t) => {
  const { state, calls, post, call } = await active(t)
  const invalid = { error: 'failed', message: 'Invalid workstation request.' }
  assert.deepEqual(await call('shell', 'a', 'fs.read'), invalid)
  assert.deepEqual(await call('unknown', 'a', 'shell'), invalid)
  assert.deepEqual(await (await post({ type: 'call', name: 'shell', op: 'shell' })).json(), invalid)
  assert.deepEqual(await (await post({ type: 'hello' })).json(), invalid)
  await assert.rejects(post('{"type":'))
  assert.deepEqual(calls, [])
  assert.deepEqual(await call('shell', 'a', 'shell'), { size: 1 })
  assert.equal(state.failed, 0)
})

test('排队过多时只拒绝多出的请求', async (t) => {
  const { state, calls, call, release } = await active(t, { hold: true })
  const all = Array.from({ length: 81 }, (_, i) => call('shell', String(i), 'shell'))
  assert.deepEqual(await Promise.race(all), {
    error: 'failed',
    message: 'Too many pending workstation requests.'
  })
  release()
  await Promise.all(all)
  assert.equal(calls.length, 80)
  assert.equal(state.failed, 0)
})

test('请求方已断开的排队调用不再交给工作机', { timeout: 10000 }, async (t) => {
  const { state, calls, channel, call, firstCall, release } = await active(t, { hold: true })
  const queued = async (count: number) => {
    while ((channel as unknown as { pending: number }).pending !== count) await wait(5)
  }
  const first = call('shell', 'a', 'shell', { command: 'first' })
  await firstCall
  const controller = new AbortController()
  const gone = assert.rejects(
    call('shell', 'b', 'shell', { command: 'gone' }, { signal: controller.signal })
  )
  await queued(2)
  controller.abort()
  await gone
  const last = call('shell', 'c', 'shell', { command: 'last' })
  await queued(3)
  await wait(50)
  release()
  assert.deepEqual([await first, await last], [{ size: 1 }, { size: 1 }])
  assert.deepEqual(calls, [
    ['shell', { command: 'first' }],
    ['shell', { command: 'last' }]
  ])
  assert.equal(state.failed, 0)
})

test('DSH 回环同样转发重复和空编号，工作机拒绝时记入诊断', async (t) => {
  const d = diagnostics(t)
  const names: string[] = []
  const { state, call } = await active(t, {
    trace: d.begin(),
    dispatch: async (_files, name) => {
      names.push(name)
      return name === 'write_file' ? { error: 'rejected' } : { ok: true }
    }
  })
  for (const id of ['same', 'same', '']) assert.deepEqual(await call('shell', id, 'dsh'), { ok: true })
  assert.deepEqual(await call('write_file', 'same', 'dsh'), { error: 'rejected' })
  assert.deepEqual(names, ['shell', 'shell', 'shell', 'write_file'])
  assert.deepEqual(
    (await d.rows()).map((row) => [row.code, row.tool, row.toolReason]),
    [['TOOL_DENIED', 'write_file', 'rejected']]
  )
  assert.equal(state.failed, 0)
})

// 真实预加载脚本、回环请求和 Cursor 事件处理。source 是子进程就绪并收到消息后执行的代码。
function cursorChat(t: TestContext, source: string, tool: Host['tool'], trace?: () => Trace) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-hooked-')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const chat = new HookedChat(
    {
      workspace: dir,
      windows: process.platform === 'win32',
      model: 'demo',
      tool,
      trace,
      lost(reason) {
        assert.fail(reason?.code)
      }
    },
    {
      dir,
      profile: { version: 'fixture', blocked: '', hashes: {}, edits: {} },
      source: `
      const send = packet => console.log(JSON.stringify({ session_id: 'demo', ...packet }))
      const init = (model = 'demo') => send({type: 'system', subtype: 'init', model})
      const done = (id, key, result = {}) =>
        send({type: 'tool_call', subtype: 'completed', call_id: id, tool_call: {[key]: {result}}})
      const finish = result => send({type: 'result', subtype: 'success', is_error: false, result})
      connect().then(() => process.stdin.once('data', async data => {
        const text = String(data)
        ${source}
      }))
    `,
      launch(root, _cwd, script, channel, input) {
        return {
          binary: process.execPath,
          env: { SystemRoot: process.env.SystemRoot },
          args: ['--permission', '--allow-fs-read=' + dir, '--allow-fs-read=' + root, script],
          prompt: input.text,
          ...cursorEvents({
            input,
            channel,
            trace: trace?.(),
            confirm: (model) => model === 'demo',
            opened() {}
          })
        }
      }
    }
  )
  t.after(() => chat.close())
  const send = async (text: string, progress?: () => void, signal = AbortSignal.timeout(8000)) => {
    let answer = ''
    await chat.send({ text, model: 'demo', signal, progress, delta: (part) => (answer += part) })
    return answer
  }
  return { dir, send }
}

test('Cursor 子进程等待工作机结果时重连，仍只执行一次并正常结束', async (t) => {
  const calls: string[] = []
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  t.after(() => finish())
  // 工具保持在途，直到驱动收到重连后的进展。
  const { dir, send } = cursorChat(
    t,
    `
        init()
        const reply = call('shell', 'a', 'shell', {command: 'example'})
        while (!fs.existsSync(path.join(dir, 'pending'))) await new Promise(r => setTimeout(r, 5))
        send({type: 'connection', subtype: 'reconnecting', attempt: 1})
        send({type: 'retry', subtype: 'starting', attempt: 1, is_resume: true})
        send({type: 'retry', subtype: 'resuming', attempt: 1, checkpoint_turn_count: 1})
        send({type: 'connection', subtype: 'reconnected'})
        send({type: 'thinking', subtype: 'delta', text: 'progress'})
        if ((await reply).exitCode !== 0) process.exit(1)
        done('a', 'shellToolCall')
        finish('ok')
    `,
    async (name) => {
      calls.push(name)
      writeFileSync(join(dir, 'pending'), '')
      await pending
      return JSON.stringify({ exitCode: 0 })
    }
  )
  assert.equal(await send('fixture', finish), 'ok')
  assert.deepEqual(calls, ['shell'])
})

// 线上错误 ERR-4ADDBE2A47308627：编辑用同一编号先读后写，曾因重复编号或缺少写入回执而中断会话。
test('Cursor 编辑用同一编号先读后写，或读取被拒绝后直接完成，本轮都正常结束', async (t) => {
  for (const rejected of [false, true]) {
    const d = diagnostics(t)
    const trace = d.begin()
    const calls: unknown[] = []
    const { send } = cursorChat(
      t,
      `
        init()
        const read = await call('read', 'edit-1', 'fs.read', {path: 'a.txt'})
        if (!read.error) await call('write', 'edit-1', 'fs.write', {path: 'a.txt', content: 'new'})
        done('edit-1', 'editToolCall', read.error ? {error: {error: read.message}} : {success: {}})
        finish(read.error || 'ok')
      `,
      async (name, args) => {
        calls.push([name, args])
        if (rejected) return JSON.stringify({ error: 'rejected', message: 'denied' })
        return JSON.stringify(name === 'fs.read' ? { content: 'old', sha256: digest } : { size: 3 })
      },
      () => trace
    )
    assert.equal(await send('编辑'), rejected ? 'rejected' : 'ok')
    const read = ['fs.read', { path: 'a.txt' }]
    const write = ['fs.write', { path: 'a.txt', content: 'new', sha256: digest }]
    assert.deepEqual(calls, rejected ? [read] : [read, write])
    assert.deepEqual(await d.rows(), [])
  }
})

test('接管会话夹坏数据仍完成，已交付后的失败只结束本轮，下一轮可继续', async (t) => {
  const d = diagnostics(t)
  let trace = d.begin()
  const { send } = cursorChat(
    t,
    `
        init(text === 'model' ? 'other' : 'demo')
        if (text === 'exit') process.exit(3)
        if (text === 'result') send({type: 'result', subtype: 'error', is_error: true})
        if (text === 'bad-line') process.stdout.write('{"type":\\n[]\\n')
        if (text === 'bad-line' || text === 'ok') finish('ok')
    `,
    async () => assert.fail(),
    () => trace
  )
  for (const [text, code] of [
    ['model', 'MODEL_MISMATCH'],
    ['exit', 'PROCESS_EXITED'],
    ['result', 'RESULT_MISSING'],
    ['missing', 'RESULT_MISSING']
  ]) {
    await assert.rejects(send(text), { code }, text)
    assert.equal(await send('ok'), 'ok', text)
  }
  trace = d.begin()
  assert.equal(await send('bad-line'), 'ok')
  assert.deepEqual(
    (await d.rows(trace)).map((row) => row.code),
    ['STREAM_INVALID_EVENT', 'STREAM_INVALID_JSON']
  )
})
test('接管会话超过 30 分钟没有输出也不结束，取消后结束子进程，下一轮可继续', async (t) => {
  const { send } = cursorChat(
    t,
    `
        init()
        if (text === 'ok') return finish('ok')
        send({type: 'thinking', subtype: 'delta', text: 'progress'})
        setInterval(() => {}, 1000)
    `,
    async () => assert.fail()
  )
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = new AbortController()
  let settled = false
  let started!: () => void
  const progress = new Promise<void>((resolve) => {
    started = resolve
  })
  const running = assert
    .rejects(send('hang', started, controller.signal), { code: 'CANCELLED' })
    .finally(() => (settled = true))
  await progress
  t.mock.timers.tick(31 * 60_000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(settled, false)
  controller.abort()
  await running
  assert.equal(await send('ok'), 'ok')
})

test('启动器未加载预加载脚本时不交付消息，文件变更后也不再启动', async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-launch-')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const marker = join(dir, 'received')
  const entry = join(dir, 'app.js')
  writeFileSync(entry, 'fixture')
  const host: Host = {
    workspace: '/demo',
    model: 'demo',
    windows: false,
    lost() {
      assert.fail()
    },
    async tool() {
      return assert.fail()
    }
  }
  const profile = {
    version: 'one',
    blocked: '',
    hashes: { 'app.js': createHash('sha256').update('fixture').digest('hex') },
    edits: {}
  }
  const config = {
    dir,
    profile,
    source: '',
    launch() {
      return {
        binary: process.execPath,
        env: { SystemRoot: process.env.SystemRoot },
        args: [
          '-e',
          "process.stdin.on('data',()=>require('node:fs').writeFileSync(process.argv[1],'bad'));setTimeout(()=>process.exit(),100)",
          marker
        ],
        prompt: 'fixture',
        packet() {
          assert.fail()
        },
        finish() {
          assert.fail()
        }
      }
    }
  }
  const chat = new HookedChat(host, config)
  t.after(() => chat.close())
  await assert.rejects(
    chat.send({
      text: 'fixture',
      model: 'demo',
      signal: AbortSignal.timeout(5000),
      delta() {
        assert.fail()
      }
    }),
    HookUnavailable
  )
  assert.equal(existsSync(marker), false)
  writeFileSync(entry, 'changed')
  assert.throws(() => new HookedChat(host, config), HookUnavailable)
})
