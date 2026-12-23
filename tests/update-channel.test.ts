import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { build } from 'esbuild'
import type { Link } from '../src/core/transport.ts'
import type { UpdateMode, UpdateState } from '../src/protocol.ts'
import { files } from '../src/update/release.ts'
import { fixture } from './release-fixture.ts'

const chunk = 512 * 1024
const release = fixture()
const version = '0.10.0'
const signed = release.signed(version, chunk * 2 + 17)

// 只在内存中替换验签公钥，传输、分片和验签走实际代码。
const bundle = await build({
  entryPoints: [join(import.meta.dirname, '../src/update/channel.ts')],
  format: 'esm',
  platform: 'node',
  bundle: true,
  write: false,
  plugins: [
    {
      name: 'test-key',
      setup(b) {
        b.onLoad({ filter: /[\\/]update[\\/]release\.ts$/ }, ({ path }) => ({
          loader: 'ts',
          contents: readFileSync(path, 'utf8').replace(
            /const releaseKey = '[^']+'/,
            "const releaseKey = '" + release.publicKey + "'"
          )
        }))
      }
    }
  ]
})
const { UpdateClient, publishRelease }: typeof import('../src/update/channel.ts') = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
)

type Frame = Record<string, unknown>
function link(deliver: (frame: Frame) => void): Link {
  let closed = false
  const listeners: (() => void)[] = []
  return {
    id: 'paired',
    name: 'test',
    send(frame) {
      if (closed) throw Error('disconnected')
      queueMicrotask(() => {
        if (!closed) deliver(frame as Frame)
      })
    },
    onClose(cb) {
      listeners.push(cb)
    },
    close() {
      closed = true
      listeners.forEach((cb) => cb())
    },
    onMessage() {}
  }
}

function setup(t: TestContext, mode: UpdateMode = 'auto') {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'device-bridge-channel-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [name, bytes] of signed) {
    const path = join(dir, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes, { flag: 'wx' })
  }
  const state: UpdateState = {
    connection: 'worker',
    mode,
    current: '0.9.9',
    offered: '',
    status: 'idle',
    percent: 0,
    message: ''
  }
  const requests: Frame[] = []
  const installs: { data: Map<string, Buffer>; dir: string; idle: () => boolean }[] = []
  const options = {
    idle: true,
    receive(frame: Frame) {
      client.receive(frame)
    },
    serve(frame: Frame) {
      publisher.serve(frame)
    }
  }
  const center = link((frame) => options.receive(frame))
  const publisher = publishRelease(center, dir)
  const worker = link((frame) => {
    requests.push(frame)
    options.serve(frame)
  })
  const client = new UpdateClient(
    worker,
    'workstation',
    async (data, dir, idle) => {
      installs.push({ data, dir, idle })
    },
    state,
    () => options.idle,
    () => {}
  )
  t.after(() => {
    worker.close()
    center.close()
  })
  return { dir, state, options, publisher, worker, requests, client, installs }
}

test('关闭时仅记录可用版本，手动模式按顺序拉取所有分片，确认时检查空闲状态', async (t) => {
  const { state, client, publisher, options, requests, installs } = setup(t, 'off')
  assert.equal(publisher.version, version)
  client.offer(publisher.version)
  await flush()
  assert.equal(state.offered, version)
  assert.equal(requests.length, 0)
  client.configure('download')
  await flush()
  assert.equal(state.status, 'ready')
  assert.equal(state.percent, 100)
  assert.deepEqual(
    requests.map((r) => [r.index, r.offset]),
    files.flatMap((_, i) =>
      i === 1
        ? [
            [i, 0],
            [i, chunk],
            [i, 2 * chunk]
          ]
        : [[i, 0]]
    )
  )
  t.mock.timers.tick(60_000)
  assert.equal(installs.length, 0)
  options.idle = false
  assert.throws(() => client.apply())
  options.idle = true
  client.apply()
  assert.equal(installs.length, 1)
  assert.deepEqual(installs[0].data, signed)
  assert.equal(installs[0].dir, 'workstation')
  assert.equal(installs[0].idle(), true)
  options.idle = false
  assert.equal(installs[0].idle(), false)
})

test('旧版、同版、无效版本和缺少本地版本时都不下载', async (t) => {
  const { state, client, requests } = setup(t)
  for (const value of [null, {}, '0.08.1', 'dev', '1.0.0/foo', '0.9.8', state.current]) {
    state.offered = ''
    client.offer(value)
  }
  state.current = ''
  state.offered = ''
  client.offer(version)
  await flush()
  assert.equal(requests.length, 0)
  assert.equal(state.status, 'idle')
})

test('自动安装要求连续空闲三秒，忙碌后重新计时，断开连接后立即失效', async (t) => {
  const { client, installs, options, worker } = setup(t)
  client.offer(version)
  await flush()
  t.mock.timers.tick(2999)
  options.idle = false
  client.idleChanged()
  t.mock.timers.tick(5000)
  assert.equal(installs.length, 0)
  options.idle = true
  client.idleChanged()
  t.mock.timers.tick(2999)
  assert.equal(installs.length, 0)
  t.mock.timers.tick(1)
  assert.equal(installs.length, 1)
  worker.close()
  assert.equal(installs[0].idle(), false)
})

test('下载后改成自动模式不重新拉取，手动点击后不再触发延时安装', async (t) => {
  const { client, installs, requests } = setup(t, 'download')
  client.offer(version)
  await flush()
  const count = requests.length
  client.configure('auto')
  client.apply()
  t.mock.timers.tick(4000)
  assert.equal(installs.length, 1)
  assert.equal(requests.length, count)
})

for (const action of ['关闭更新', '断开连接']) {
  test('自动安装前' + action + '会取消定时任务', async (t) => {
    const { worker, client, installs, state } = setup(t)
    client.offer(version)
    await flush()
    assert.equal(state.status, 'ready')
    if (action === '断开连接') worker.close()
    else client.configure('off')
    t.mock.timers.tick(60_000)
    assert.equal(installs.length, 0)
    assert.throws(() => client.apply())
  })
}

test('下载中断会超时，重新拉取时忽略上次的迟到分片', async (t) => {
  const { client, state, requests, options, installs } = setup(t)
  let delayed: Frame | undefined
  options.receive = (frame) => {
    if (frame.index === 1) delayed = frame
    else client.receive(frame)
  }
  client.offer(version)
  await flush()
  assert.ok(delayed)
  t.mock.timers.tick(30_000)
  assert.equal(state.status, 'error')
  assert.equal(state.percent, 0)
  assert.equal(installs.length, 0)
  options.receive = (frame) => client.receive(frame)
  client.configure('download')
  client.receive(delayed)
  await flush()
  assert.notEqual(requests.at(-1)?.sid, delayed.sid)
  assert.equal(state.status, 'ready')
})

for (const action of ['关闭更新', '断开连接']) {
  test('下载途中' + action + '会丢弃尚未处理的分片', async (t) => {
    const { worker, client, options, requests, installs } = setup(t)
    options.receive = (frame) => {
      if (frame.index === 1) {
        if (action === '断开连接') worker.close()
        else client.configure('off')
      }
      client.receive(frame)
    }
    client.offer(version)
    await flush()
    t.mock.timers.tick(60_000)
    assert.equal(requests.length, 2)
    assert.equal(installs.length, 0)
    assert.throws(() => client.apply())
  })
}

const faults: Record<string, (frame: Frame) => Frame> = {
  错序文件: (f) => ({ ...f, index: 2 }),
  重复分片: (f) => ({ ...f, offset: 0 }),
  超过单文件限制: (f) => ({ ...f, size: 8 * 1024 * 1024 + 1 }),
  文件大小中途变化: (f) => ({ ...f, size: Number(f.size) + 1 }),
  短分片: (f) => ({ ...f, body: 'YQ==' }),
  超长分片: (f) => ({ ...f, body: String(f.body) + 'AAAA' }),
  等长篡改: (f) => ({ ...f, body: Buffer.alloc(chunk, 66).toString('base64') })
}
for (const [fault, mutate] of Object.entries(faults)) {
  test('工作机拒绝' + fault, async (t) => {
    const { client, state, options, installs, requests } = setup(t)
    options.receive = (f) => client.receive(f.index === 1 && f.offset === chunk ? mutate(f) : f)
    client.offer(version)
    await flush()
    t.mock.timers.tick(3000)
    assert.equal(state.status, 'error')
    assert.equal(state.percent, 0)
    assert.equal(installs.length, 0)
    assert.equal(requests.length, fault === '等长篡改' ? files.length + 2 : 3)
  })
}

test('签名有效但与中心宣告版本不一致也拒绝安装', async (t) => {
  const { client, state, options, publisher, installs } = setup(t)
  options.serve = (f) => publisher.serve({ ...f, version })
  client.offer('1.0.0')
  await flush()
  t.mock.timers.tick(3000)
  assert.equal(state.status, 'error')
  assert.equal(installs.length, 0)
})

test('中心拒绝越界、重放、版本错误和对已篡改目录的拉取请求', async (t) => {
  const { publisher, options, dir } = setup(t)
  const replies: Frame[] = []
  options.receive = (f) => replies.push(f)
  const request = { kind: 'releaseGet', version, sid: 'first', index: 0, offset: 0 }
  assert.equal(publisher.serve({ kind: 'other' }), false)
  for (const frame of [
    { ...request, index: files.length },
    { ...request, offset: -1 },
    { ...request, version: '3.0.0' },
    request,
    request
  ])
    assert.equal(publisher.serve(frame), true)
  await flush()
  assert.deepEqual(
    replies.map((x) => x.error),
    [true, true, true, undefined, true]
  )
  t.mock.timers.tick(3000)
  writeFileSync(join(dir, 'worker.mjs'), 'tampered')
  publisher.serve({ ...request, sid: 'second' })
  await flush()
  assert.deepEqual(replies.at(-1), { kind: 'releasePart', sid: 'second', error: true })
})

test('中心更新只接受当前配对连接协商的确切版本，重复请求与撤回授权都不能触发安装', async (t) => {
  const { state, client, requests, installs } = setup(t, 'center')
  client.offer(version)
  client.request(state.current, version)
  await flush()
  assert.equal(requests.length, 0)
  client.offer(version, true)
  client.request('0.9.8', version)
  client.request(state.current, '0.11.0')
  client.request(state.current, undefined)
  await flush()
  assert.ok(requests.length)
  for (const r of requests) {
    assert.deepEqual(
      { ...r, sid: '' },
      {
        kind: 'deviceStatus',
        sid: '',
        version: state.current,
        enabled: true,
        status: 'idle',
        percent: 0
      }
    )
  }
  client.request(state.current, version)
  client.request(state.current, version)
  await flush()
  assert.equal(state.status, 'ready')
  assert.equal(requests.filter((r) => r.kind === 'releaseGet' && !r.index && !r.offset).length, 1)
  t.mock.timers.tick(2999)
  client.configure('off')
  client.request(state.current, version)
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(requests.at(-1)?.enabled, false)
  assert.equal(installs.length, 0)
  assert.equal(state.status, 'idle')
})

test('手动安装不能被中心请求改为自动安装，已开启自动安装的设备不会重复下载', async (t) => {
  const { state, client, requests, installs } = setup(t, 'download')
  client.offer(version, true)
  await flush()
  assert.equal(state.status, 'ready')
  client.request(state.current, version)
  t.mock.timers.tick(6000)
  await flush()
  assert.equal(requests.at(-1)?.enabled, false)
  assert.equal(installs.length, 0)
  client.configure('auto')
  client.request(state.current, version)
  await flush()
  assert.equal(requests.at(-1)?.enabled, true)
  t.mock.timers.tick(3000)
  assert.equal(installs.length, 1)
  assert.equal(requests.filter((r) => r.kind === 'releaseGet' && !r.index && !r.offset).length, 1)
})

test('工作机可以重试中心发起的失败更新，错误详情留在本机', async (t) => {
  const { state, client, options, requests, installs } = setup(t, 'center')
  client.offer(version, true)
  const receive = options.receive
  options.receive = (frame) => client.receive({ ...frame, error: true })
  client.request(state.current, version)
  await flush()
  assert.equal(state.status, 'error')
  assert.equal(requests.at(-1)?.status, 'error')
  assert.equal('message' in requests.at(-1)!, false)
  options.receive = receive
  t.mock.timers.tick(2100)
  client.retry()
  await flush()
  assert.equal(state.status, 'ready')
  t.mock.timers.tick(3000)
  assert.equal(installs.length, 1)
})
