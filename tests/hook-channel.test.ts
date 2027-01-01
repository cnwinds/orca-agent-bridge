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
import { Fault, Diagnostics, sanitize, type Trace } from '../src/core/diagnostics.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'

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
  const hold = new Promise<void>((resolve) => t.after(() => resolve()))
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
      return JSON.stringify(
        name === 'fs.read' ? { sha256: 'a'.repeat(64), content: 'hello' } : { size: 1 }
      )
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
  const post = async (data: object, headers = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(data)
    })
  const hello = { type: 'hello', ...identity, challenge }
  return { state, calls, channel, post, hello, firstCall }
}
test('后台命令只登记拒绝，不能充当成功回执，也不能执行两次', async (t) => {
  const d = new Diagnostics(new DiagnosticStore(undefined, sanitize))
  t.after(() => d.close())
  const trace = d.begin('center', 'stream', { agent: 'cursor', fullAccess: true })
  const { channel, calls, post, hello } = await setup(t, { trace })
  const { ready } = await (await post(hello)).json()
  await post({ type: 'ready', ready })
  const deny = { type: 'call', name: 'shell', id: 'local-only', op: 'deny-background', args: {} }
  assert.deepEqual(await (await post(deny)).json(), { error: 'rejected' })
  assert.throws(
    () => channel.consume(['shell'], deny.id),
    (e) => e instanceof Fault && e.details.toolReason === 'receipt_mismatch'
  )
  channel.consume(['shell'], deny.id, true)
  assert.throws(
    () => channel.consume(['shell'], deny.id, true),
    (e) => e instanceof Fault && e.code === 'TOOL_RECEIPT_MISSING'
  )
  await assert.rejects(post({ ...deny, op: 'shell' }))
  assert.deepEqual(calls, [])
  const row = (await d.query({}, [])).rows[0]
  assert.equal(row.toolReason, 'blocked_background')
  assert.equal(row.confirmed, false)
  assert.ok(!JSON.stringify(row).includes(deny.id))
})

test('工作机尚未完成时缺回执，诊断取本次工具和等待状态', async (t) => {
  const { channel, post, hello, firstCall } = await setup(t, { hold: true })
  const { ready } = await (await post(hello)).json()
  await post({ type: 'ready', ready })
  const blocked = post({ type: 'call', name: 'shell', op: 'shell', id: 'pending', args: {} }).catch(
    () => {}
  )
  await firstCall
  assert.throws(
    () => channel.consume(['shell'], 'pending'),
    (e) =>
      e instanceof Fault &&
      e.details.tool === 'shell' &&
      e.details.toolReason === 'pending_receipt' &&
      !e.details.confirmed
  )
  channel.close()
  await blocked
})
test('握手标识、指纹、版本、重复和未就绪调用都不能交付用户输入', async (t) => {
  for (const bad of [{ challenge: 'x' }, { hashes: {} }, { version: 'bad' }, { type: 'call' }, {}]) {
    const { post, state, hello } = await setup(t)
    assert.equal((await post(hello, { origin: 'https://invalid.test' })).status, 403)
    if (!Object.keys(bad).length) await post(hello)
    await assert.rejects(post({ ...hello, ...bad }))
    assert.equal(state.sent, 0)
    assert.equal(state.failed, 1)
  }
})
test('回环按顺序执行并绑定摘要和回执，关闭后端口立即失效', async (t) => {
  const { post, state, calls, channel, hello, firstCall } = await setup(t)
  const { ready } = await (await post(hello)).json()
  assert.equal(state.sent, 0)
  await post({ type: 'ready', ready })
  assert.equal(state.sent, 1)
  const path = 'D:/project/file.txt'
  const read = post({ type: 'call', name: 'read', id: '1', op: 'fs.read', args: { path } })
  await firstCall
  const write = post({
    type: 'call',
    name: 'write',
    id: '2',
    op: 'fs.write',
    args: { path: 'file.txt', content: 'y' }
  })
  assert.equal((await (await read).json()).content, 'hello')
  assert.equal((await (await write).json()).size, 1)
  assert.equal(state.most, 1)
  assert.deepEqual(calls, [
    ['fs.read', { path }],
    ['fs.write', { path: 'file.txt', content: 'y', sha256: 'a'.repeat(64) }]
  ])
  assert.throws(() => channel.consume(['write'], '1'))
  channel.consume(['read'], '1')
  assert.throws(() => channel.consume(['read'], '1'))
  channel.consume(['write'], '2')
  channel.close()
  await assert.rejects(post(hello))
})

test('Cursor 回环拒绝空或空白 id，销毁连接且不再转发', async (t) => {
  for (const id of ['', ' ', ' \t\n ']) {
    const { post, state, calls, hello } = await setup(t)
    const { ready } = await (await post(hello)).json()
    await post({ type: 'ready', ready })
    await assert.rejects(
      post({ type: 'call', name: 'shell', id, op: 'shell', args: { command: 'echo hi' } })
    )
    assert.equal(state.failed, 1)
    assert.equal(state.sent, 1)
    assert.deepEqual(calls, [])
  }
})

test('Cursor 回环在途重复 id 不再次执行', { timeout: 5000 }, async (t) => {
  const { post, state, calls, hello, firstCall, channel } = await setup(t, { hold: true })
  const { ready } = await (await post(hello)).json()
  await post({ type: 'ready', ready })
  const packet = {
    type: 'call',
    name: 'shell',
    id: 'same',
    op: 'shell',
    args: { command: 'echo hi' }
  }
  const first = assert.rejects(post(packet))
  await firstCall
  // 标准输出的 tool_call 尚未到达，仅回环请求就足以阻止从头重试。
  const events = cursorEvents(
    { text: 'demo', model: 'demo', signal: t.signal, delta() {} },
    channel,
    () => true,
    () => {}
  )
  events.packet({ type: 'system', subtype: 'init', session_id: 'demo' })
  events.packet({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'demo' }] } })
  assert.throws(
    () =>
      events.packet({
        type: 'retry',
        subtype: 'starting',
        session_id: 'demo',
        attempt: 1,
        is_resume: false
      }),
    { code: 'CURSOR_RETRY_BLOCKED' }
  )
  await Promise.all([first, assert.rejects(post(packet))])
  assert.equal(state.failed, 1)
  assert.equal(calls.length, 1)
})

test('Cursor 回环在已消费回执后仍拒绝重复 id，不同 id 正常', async (t) => {
  const { post, state, calls, channel, hello } = await setup(t)
  const { ready } = await (await post(hello)).json()
  await post({ type: 'ready', ready })
  const call = (id: string) =>
    post({ type: 'call', name: 'shell', id, op: 'shell', args: { command: 'echo ' + id } })
  assert.equal((await (await call('a')).json()).size, 1)
  assert.equal((await (await call('b')).json()).size, 1)
  channel.consume(['shell'], 'a')
  channel.consume(['shell'], 'b')
  assert.equal(calls.length, 2)
  await assert.rejects(call('a'))
  assert.equal(state.failed, 1)
  assert.equal(calls.length, 2)
})

test('Cursor 回环跨工具复用同一 id 被拒绝', async (t) => {
  const { post, state, calls, channel, hello } = await setup(t)
  const { ready } = await (await post(hello)).json()
  await post({ type: 'ready', ready })
  const first = await (
    await post({
      type: 'call',
      name: 'shell',
      id: 'shared',
      op: 'shell',
      args: { command: 'echo hi' }
    })
  ).json()
  assert.equal(first.size, 1)
  channel.consume(['shell'], 'shared')
  await assert.rejects(
    post({
      type: 'call',
      name: 'write',
      id: 'shared',
      op: 'fs.write',
      args: { path: 'file.txt', content: 'y' }
    })
  )
  assert.equal(state.failed, 1)
  assert.equal(calls.length, 1)
})

test('DSH 回环保持原行为，重复 id 和空 id 仍正常转发', async (t) => {
  let dispatched = 0
  const { post, state, hello } = await setup(t, {
    dispatch: async () => {
      dispatched++
      return { ok: true }
    }
  })
  const { ready } = await (await post(hello)).json()
  await post({ type: 'ready', ready })
  const call = (id: string) => post({ type: 'call', name: 'shell', id, op: 'dsh', args: {} })
  assert.deepEqual(await (await call('same')).json(), { ok: true })
  assert.deepEqual(await (await call('same')).json(), { ok: true })
  assert.deepEqual(await (await call('')).json(), { ok: true })
  assert.equal(dispatched, 3)
  assert.equal(state.failed, 0)
})

test('Cursor 子进程等待工作机结果时重连，仍只执行一次并正常结束', async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-reconnect-')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const calls: string[] = []
  const deltas: string[] = []
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  t.after(() => finish())
  // 真实预加载和回环请求。工具保持在途，直到驱动收到重连后的进展。
  const chat = new HookedChat(
    {
      workspace: dir,
      windows: process.platform === 'win32',
      model: 'demo',
      async tool(name) {
        calls.push(name)
        writeFileSync(join(dir, 'pending'), '')
        await pending
        return JSON.stringify({ exitCode: 0 })
      },
      lost(reason) {
        assert.fail(reason?.code)
      }
    },
    {
      dir,
      profile: { version: 'fixture', blocked: '', hashes: {}, edits: {} },
      source: `
      const send = packet => console.log(JSON.stringify({ session_id: 'demo', ...packet }))
      connect().then(() => process.stdin.once('data', async data => {
        send({type: 'system', subtype: 'init', model: 'demo'})
        send({type: 'user', message: {role: 'user', content: [{type: 'text', text: String(data)}]}})
        const tool = {type: 'tool_call', call_id: 'a', tool_call: {shellToolCall: {}}}
        send({...tool, subtype: 'started'})
        const reply = call('shell', 'a', 'shell', {command: 'example'})
        while (!fs.existsSync(path.join(dir, 'pending'))) await new Promise(r => setTimeout(r, 5))
        send({type: 'connection', subtype: 'reconnecting', attempt: 1})
        send({type: 'retry', subtype: 'starting', attempt: 1, is_resume: true})
        send({type: 'retry', subtype: 'resuming', attempt: 1, checkpoint_turn_count: 1})
        send({type: 'connection', subtype: 'reconnected'})
        send({type: 'thinking', subtype: 'delta', text: 'progress'})
        if ((await reply).exitCode !== 0) process.exit(1)
        send({...tool, subtype: 'completed'})
        send({type: 'result', subtype: 'success', is_error: false, result: 'ok'})
      }))
    `,
      launch(root, _cwd, script, channel, input) {
        return {
          binary: process.execPath,
          env: { SystemRoot: process.env.SystemRoot },
          args: ['--permission', '--allow-fs-read=' + dir, '--allow-fs-read=' + root, script],
          prompt: input.text,
          ...cursorEvents(
            input,
            channel,
            (m) => m === 'demo',
            () => {}
          )
        }
      }
    }
  )
  t.after(() => chat.close())
  await chat.send({
    text: 'fixture',
    model: 'demo',
    signal: AbortSignal.timeout(8000),
    progress: finish,
    delta: (part) => deltas.push(part)
  })
  assert.deepEqual(calls, ['shell'])
  assert.deepEqual(deltas, ['ok'])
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
