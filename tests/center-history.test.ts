import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { serveConnection, type Runtime } from '../src/core/center.ts'
import { Threads } from '../src/core/threads.ts'
import type { Link } from '../src/core/transport.ts'

// 模拟 app-server。每个保存的会话对应 CODEX_HOME/threads 里的一个文件，不启动 Codex，也不联网。
const server = String.raw`
import { createInterface } from 'node:readline'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n')
const file = id => join(process.env.CODEX_HOME, 'threads', id)
const missing = { code: -32600, message: 'no rollout found for thread' }
let threadId = ''
let n = 0
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  const reply = result => send({ id, result })
  const policy = { modelProvider: 'fake', model: 'shared', sandbox: { type: 'readOnly', networkAccess: false },
    approvalsReviewer: 'user', approvalPolicy: 'on-request' }
  if (method === 'config/read') reply({ config: {
    model_provider: 'fake', model_providers: { fake: { base_url: 'http://127.0.0.1:12345/v1' } } } })
  else if (method === 'model/list') reply({ data: [
    { model: 'shared', inputModalities: ['text', 'image'] }, { model: 'plain', inputModalities: ['text'] } ] })
  else if (method === 'thread/start') {
    threadId = randomUUID()
    if (!params.ephemeral) writeFileSync(file(threadId), '')
    reply({ ...policy, thread: { id: threadId }, runtimeWorkspaceRoots: ['/project'] })
  } else if (method === 'thread/resume') {
    if (!existsSync(file(params.threadId))) { send({ id, error: missing }); continue }
    threadId = params.threadId
    reply({ ...policy, thread: { id: threadId }, runtimeWorkspaceRoots: [] })
  } else if (method === 'thread/delete') {
    if (!existsSync(file(params.threadId))) { send({ id, error: missing }); continue }
    rmSync(file(params.threadId))
    reply({})
  } else if (method === 'turn/start') {
    const turnId = String(++n)
    reply({ turn: { id: turnId } })
    const text = JSON.stringify(params.input.map(x => x.text ?? x.url))
    send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: 'm', text } } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  } else reply({})
}
process.exit(0)
`

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-history-test-'))
  const script = join(root, 'mock.mjs')
  writeFileSync(script, server)
  mkdirSync(join(root, 'threads'))
  const links: Link[] = []
  t.after(async () => {
    for (const link of links) link.close()
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 })
  })
  const file = join(root, 'data', 'threads.json')
  const runtime = (): Runtime => ({
    binary: process.execPath,
    threads: new Threads(file),
    lab: {
      env: { CODEX_HOME: root, NODE_OPTIONS: '--import=' + pathToFileURL(script).href },
      endpoint: 'http://127.0.0.1:12345/v1'
    }
  })
  function device(shared: Runtime, id: string = randomUUID()) {
    const out: any[] = []
    let receive!: (v: unknown) => void
    let end = () => {}
    let closed = false
    const link: Link = {
      id,
      name: '模拟工作机',
      access: { codex: '*' },
      send: (packet) => {
        out.push(packet)
      },
      onMessage: (fn) => {
        receive = fn
      },
      onClose: (fn) => {
        end = fn
      },
      close: () => {
        closed = true
        end()
      }
    }
    links.push(link)
    serveConnection(link, shared)
    let sid: string = randomUUID()
    async function ask(kind: string, fields = {}) {
      const index = out.length
      receive({ kind, sid, ...fields })
      const until = Date.now() + 10000
      while (out.length === index && !closed && Date.now() < until) await sleep(8)
      return out[index]?.event ?? out[index]
    }
    return {
      id,
      ask,
      send: (kind: string, fields = {}) => receive({ kind, sid, ...fields }),
      start(fields = {}) {
        sid = randomUUID()
        return ask('start', { model: 'shared', workspace: '/project', chat: 1, ...fields })
      },
      stop: () => receive({ kind: 'stop', sid })
    }
  }
  return { runtime, device, file, saved: () => readdirSync(join(root, 'threads')) }
}

test('会话只能由原来的设备在原来的项目里恢复，中心重启后仍然有效', { timeout: 60000 }, async (t) => {
  const { runtime, device, saved } = setup(t)
  let center = runtime()
  const work = device(center)
  const first = await work.start()
  assert.equal(first.type, 'ready')
  assert.equal(first.resumed, false)
  const { thread } = first
  assert.deepEqual(saved(), [thread])
  work.stop()
  const again = await work.start({ thread })
  assert.deepEqual([again.thread, again.resumed], [thread, true])
  assert.equal((await work.ask('prompt', { text: '继续' })).text, '["继续"]')
  work.stop()

  center = runtime()
  const other = device(center)
  const foreign = await other.start({ thread })
  assert.equal(foreign.resumed, false)
  assert.notEqual(foreign.thread, thread)
  const same = device(center, work.id)
  const moved = await same.start({ thread, workspace: '/other' })
  assert.notEqual(moved.thread, thread)
  same.stop()
  const back = await same.start({ thread })
  assert.deepEqual([back.thread, back.resumed], [thread, true])
})

test('Codex 编辑工具升级和回退时重建一次，能力相同时继续原线程', async (t) => {
  const { runtime, device, saved } = setup(t)
  const work = device(runtime())
  const old = await work.start()
  work.stop()
  const fresh = await work.start({ liveEdits: 1, thread: old.thread })
  assert.equal(fresh.toolsChanged, true)
  assert.equal(fresh.resumed, false)
  assert.notEqual(fresh.thread, old.thread)
  work.stop()
  const same = device(runtime(), work.id)
  const resumed = await same.start({ liveEdits: 1, thread: fresh.thread })
  assert.equal(resumed.resumed, true)
  assert.equal(resumed.thread, fresh.thread)
  assert.equal(resumed.toolsChanged, undefined)
  same.stop()
  const legacy = await same.start({ thread: fresh.thread })
  assert.equal(legacy.toolsChanged, true)
  assert.equal(legacy.resumed, false)
  assert.equal(saved().length, 3)
})

test('旧版工作机仍使用不保存的会话，也不会收到新的标识', { timeout: 30000 }, async (t) => {
  const { runtime, device, saved } = setup(t)
  const work = device(runtime())
  const ready = await work.start({ chat: undefined, thread: randomUUID() })
  assert.equal(ready.type, 'ready')
  assert.ok(!('thread' in ready) && !('resumed' in ready))
  assert.deepEqual(saved(), [])
})

test('清除只删除这台设备的会话，正在使用的保留到下次', { timeout: 60000 }, async (t) => {
  const { runtime, device, saved, file } = setup(t)
  const center = runtime()
  const work = device(center)
  const other = device(center)
  const kept = await other.start()
  await work.start()
  assert.equal(saved().length, 2)
  const busy = await work.ask('forget')
  assert.deepEqual([busy.kind, busy.done], ['forgotten', false])
  assert.equal(saved().length, 2)
  assert.equal((await work.ask('prompt', { text: '仍可使用' })).type, 'complete')
  work.stop()
  const done = await work.ask('forget')
  assert.equal(done.done, true)
  assert.deepEqual(saved(), [kept.thread])
  assert.equal(new Threads(file).ofDevice(work.id).length, 0)
  assert.equal(new Threads(file).ofDevice(other.id).length, 1)
  assert.equal((await device(center).ask('forget')).done, true)
  assert.ok(existsSync(file))
})

test(
  '图片逐张接收并核对数量，取消或核对失败后不会带到下一条消息，会话可继续',
  { timeout: 60000 },
  async (t) => {
    const { runtime, device } = setup(t)
    const center = runtime()
    const work = device(center)
    await work.ask('nativeModels', { sid: randomUUID() })
    await work.start()
    const image = { mimeType: 'image/png', data: 'iVBORw0KGgo=' }
    work.send('image', image)
    work.send('image', { ...image, mimeType: 'image/webp' })
    const reply = await work.ask('prompt', { text: '看图', images: 2, context: '早先' })
    assert.deepEqual(JSON.parse(reply.text), [
      '早先\n\nCurrent message:\n看图',
      'data:image/png;base64,iVBORw0KGgo=',
      'data:image/webp;base64,iVBORw0KGgo='
    ])
    work.send('image', image)
    work.send('cancel')
    assert.equal((await work.ask('prompt', { text: '不带图' })).text, '["不带图"]')
    work.send('image', image)
    const refused = await work.ask('prompt', { text: '看图', images: 1, model: 'plain' })
    assert.equal(refused.type, 'failure')
    assert.match(refused.text, /不支持图片/)
    assert.equal((await work.ask('prompt', { text: '再来' })).type, 'complete')

    // 内容不符的消息只结束这一条，留下的图片作废，同一会话继续可用。
    const cases: { name: string; images: object[]; prompt: object }[] = [
      { name: '少一张', images: [], prompt: { images: 1 } },
      { name: '格式不支持', images: [{ ...image, mimeType: 'image/svg+xml' }], prompt: { images: 1 } },
      {
        name: '图片过大',
        images: [{ ...image, data: 'A'.repeat(4.5 * 1024 * 1024 + 4) }],
        prompt: { images: 1 }
      },
      { name: '一好一坏', images: [image, { ...image, data: '' }], prompt: { images: 2 } },
      { name: '附带内容过长', images: [], prompt: { context: '字'.repeat(40000) } }
    ]
    for (const { name, images, prompt } of cases) {
      for (const item of images) work.send('image', item)
      const bad = await work.ask('prompt', { text: name, ...prompt })
      assert.equal(bad.type, 'failure', name)
      assert.match(bad.text, /没有发送/, name)
      assert.equal((await work.ask('prompt', { text: '继续' })).text, '["继续"]', name)
    }
  }
)
