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
import { HookChannel, WorkFiles } from '../src/agents/hooked/channel.ts'
import type { Host } from '../src/agents/process-chat.ts'

async function setup(t: TestContext) {
  const state = { sent: 0, failed: 0, running: 0, most: 0 }
  const calls: unknown[] = []
  const host: Host = {
    workspace: 'D:\\project',
    windows: true,
    model: 'demo',
    lost() {},
    async tool(name, args) {
      state.most = Math.max(state.most, ++state.running)
      calls.push([name, args])
      await wait(10)
      state.running--
      return JSON.stringify(
        name === 'fs.read' ? { sha256: 'a'.repeat(64), content: 'hello' } : { size: 1 }
      )
    }
  }
  const identity = { version: '1', hashes: { 'a.js': 'demo' } }
  const channel = new HookChannel(host, new WorkFiles(host), identity, () => state.failed++)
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
  return { state, calls, channel, post, hello }
}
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
  const { post, state, calls, channel, hello } = await setup(t)
  const { ready } = await (await post(hello)).json()
  assert.equal(state.sent, 0)
  await post({ type: 'ready', ready })
  assert.equal(state.sent, 1)
  const path = 'D:/project/file.txt'
  const read = post({ type: 'call', name: 'read', id: '1', op: 'fs.read', args: { path } })
  while (!calls.length) await wait(1)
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
