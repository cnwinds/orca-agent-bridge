import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { build } from 'esbuild'
import type { Link } from '../src/core/transport.ts'
import type { UpdateState } from '../src/protocol.ts'
import { files } from '../src/update/release.ts'
import { fixture } from './release-fixture.ts'

const chunk = 512 * 1024
const release = fixture()
const version = '0.10.0'
const signed = release.signed(version, chunk * 2 + 17)

// 在内存中替换验签公钥和工作机的附件下载，传输、分片和验签走实际代码。
const bundle = await build({
  stdin: {
    contents: "export * from './update/channel.ts'; export { fault } from './core/diagnostics.ts'",
    resolveDir: join(import.meta.dirname, '../src')
  },
  format: 'esm',
  platform: 'node',
  bundle: true,
  write: false,
  plugins: [
    {
      name: 'test-key',
      setup(b) {
        b.onLoad({ filter: /[\\/]update[\\/]proof\.ts$/ }, () => ({
          loader: 'ts',
          contents: `export async function gitProof(version, hash) {
            if (version !== '${version}' || hash !== '${JSON.parse(release.proof(signed).toString()).contentHash}') throw Error()
            return Buffer.from('${release.proof(signed).toString('base64')}', 'base64')
          }`
        }))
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
const {
  UpdateClient,
  UpdateQueue,
  publishRelease,
  fault
}: typeof import('../src/update/channel.ts') &
  Pick<typeof import('../src/core/diagnostics.ts'), 'fault'> = await import(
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

function setup(t: TestContext, shared?: InstanceType<typeof UpdateQueue>, contents = signed) {
  if (!shared) t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const queue = shared ?? new UpdateQueue()
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'device-bridge-channel-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [name, bytes] of contents) {
    const path = join(dir, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes, { flag: 'wx' })
  }
  const state: UpdateState = {
    mode: 'off',
    current: '0.9.9',
    offered: '',
    status: 'idle',
    percent: 0,
    message: ''
  }
  const requests: Frame[] = []
  const reports: Frame[] = []
  const installs: {
    data: Map<string, Buffer>
    dir: string
    idle: () => boolean
    git?: Parameters<import('../src/update/channel.ts').Install>[3]
    switchFromGit?: boolean
  }[] = []
  const options = {
    idle: true,
    source: async (): Promise<'git' | 'folder'> => 'folder',
    proof: async (): Promise<Buffer> => release.proof(contents),
    failure: undefined as Error | undefined,
    installing: undefined as Promise<void> | undefined,
    receive(frame: Frame) {
      client.receive(frame)
    },
    serve(frame: Frame) {
      publisher.serve(frame)
    }
  }
  const center = link((frame) => options.receive(frame))
  const publisher = publishRelease(center, dir, () => options.proof())
  const worker = link((frame) => {
    if (frame.kind === 'deviceStatus') reports.push(frame)
    else requests.push(frame)
    options.serve(frame)
  })
  const client = new UpdateClient(
    worker,
    'workstation',
    async (data, dir, idle, git, switchFromGit) => {
      installs.push({ data, dir, idle, git, ...(switchFromGit && { switchFromGit }) })
      if (options.failure) throw options.failure
      if (options.installing) await options.installing
    },
    state,
    () => options.idle,
    () => {},
    undefined,
    queue,
    () => options.source()
  )
  t.after(() => {
    worker.close()
    center.close()
  })
  return { dir, state, options, publisher, worker, requests, reports, client, installs, queue }
}

test('中心指定传包时不请求 Git 安装信息，关闭策略后清除待安装包和切换许可', async (t) => {
  const { client, options, requests, state, installs } = setup(t)
  options.source = async () => 'git'
  options.idle = false
  client.offer(version, true, true, true)
  await flush()
  assert.equal(state.status, 'ready')
  assert.equal(state.source, 'folder')
  assert.equal(requests.length >= files.length, true)
  assert.ok(requests.every((p) => p.git === undefined))
  const count = requests.length
  client.offer(version, true, true, true)
  await flush()
  assert.equal(requests.length, count)
  client.offer(version, true, false, true)
  options.idle = true
  client.idleChanged()
  t.mock.timers.tick(5000)
  assert.equal(installs.length, 0)
  client.offer(version, true, false)
  client.request(state.current, version, 'again')
  await flush()
  t.mock.timers.tick(3000)
  await flush()
  assert.equal(requests.at(-1)?.git, 1)
  assert.equal(installs.length, 1)
  assert.equal(installs[0].switchFromGit, undefined)
  assert.equal(installs[0].data.size, 0)
})

test('旧中心未指定传包时 Git 工作机只请求单帧签名信息，空闲后交给 Orca 安装一次', async (t) => {
  const { client, options, requests, reports, state, installs } = setup(t)
  options.source = async () => 'git' as const
  const replies: Frame[] = []
  options.receive = (p) => {
    replies.push(p)
    client.receive(p)
  }
  options.idle = false
  client.offer(version, true, true)
  await flush()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].git, 1)
  assert.equal(requests[0].index, files.length)
  assert.equal(replies.length, 1)
  assert.equal(replies[0].body, undefined)
  assert.ok(JSON.stringify(replies[0]).length < 2048)
  assert.equal(reports.at(-1)?.source, 'git')
  assert.equal(state.status, 'ready')
  t.mock.timers.tick(60000)
  assert.equal(installs.length, 0)
  options.idle = true
  client.idleChanged()
  t.mock.timers.tick(3000)
  await flush()
  assert.equal(installs.length, 1)
  assert.equal(installs[0].data.size, 0)
  assert.deepEqual(installs[0].git?.proof, release.proof(signed))
  assert.equal(installs[0].git?.version, version)
  assert.equal(requests.length, 1)
})

test('中心无法取得附件时 Git 工作机只补取签名信息，签名不符时停止', async (t) => {
  const { client, options, requests, state, installs } = setup(t)
  options.source = async () => 'git' as const
  options.proof = async () => {
    throw fault('UPDATE_INSTALL', { updateStep: 'git_mismatch' })
  }
  client.offer(version, true, true)
  await flush()
  assert.equal(state.status, 'error')
  t.mock.timers.tick(3000)
  assert.equal(installs.length, 0)
  options.proof = async () => {
    throw fault('UPDATE_INSTALL', { updateStep: 'git_proof', http: 503 })
  }
  client.request(state.current, version, 'retry')
  await flush()
  assert.equal(state.status, 'ready')
  t.mock.timers.tick(3000)
  await flush()
  assert.equal(requests.length, 2)
  assert.ok(requests.every((frame) => frame.git === 1))
  assert.equal(installs.length, 1)
  assert.deepEqual(installs[0].git?.proof, release.proof(signed))
  assert.equal(installs[0].data.size, 0)
})

test('Git 手动许可只消费一次，拒绝伪造提交、旧版整包和签名不符，不回退到另一来源', async (t) => {
  const { client, publisher, options, requests, state, installs } = setup(t)
  options.source = async () => 'git' as const
  publisher.setAutoUpdate(false)
  client.offer(version, true, false)
  for (const changes of [
    { hash: 'a'.repeat(64) },
    { git: 0, body: 'AA==' },
    { proof: 'fake' },
    { proof: fixture().proof(signed).toString('base64') }
  ]) {
    const sid = 'manual-' + requests.length
    options.receive = (p) => client.receive({ ...p, ...changes })
    publisher.permit(sid, true)
    client.request(state.current, version, sid)
    await flush()
    assert.equal(state.status, 'error')
    t.mock.timers.tick(3000)
  }
  assert.equal(requests.length, 4)
  assert.ok(requests.every((r) => r.git === 1))
  assert.equal(installs.length, 0)
})

test('查询来源期间撤销或断线不发起下载，旧查询不能影响新请求', async (t) => {
  const { client, options, state, requests, worker } = setup(t)
  let finish!: (source: 'git') => void
  options.source = () =>
    new Promise((resolve) => {
      finish = resolve
    })
  client.offer(version, true, true)
  client.offer(version, true, false)
  finish('git')
  await flush()
  assert.equal(requests.length, 0)
  assert.equal(state.status, 'idle')
  client.request(state.current, version, 'again')
  worker.close()
  finish('git')
  await flush()
  assert.equal(requests.length, 0)
})

test('中心关闭自动更新丢弃尚未发出的 Git 签名信息，不续用上一轮许可', async (t) => {
  const { client, publisher, options, installs, state, requests } = setup(t)
  options.source = async () => 'git' as const
  let done!: (proof: Buffer) => void
  options.proof = () =>
    new Promise<Buffer>((resolve) => {
      done = resolve
    })
  client.offer(version, true, true)
  await flush()
  assert.equal(requests.length, 1)
  publisher.setAutoUpdate(false)
  client.offer(version, true, false)
  done(release.proof(signed))
  await flush()
  t.mock.timers.tick(60000)
  assert.equal(state.status, 'idle')
  assert.equal(installs.length, 0)
})

test('工作机安装失败只上报编号和固定字段，手动重试不带旧故障', async (t) => {
  const { client, state, options, reports } = setup(t)
  options.failure = fault('UPDATE_INSTALL', {
    updateStep: 'git_ref',
    http: 429,
    systemCode: 'private-text',
    failedStep: 'backup'
  })
  options.failure.message = 'private-text'
  client.offer(version, true, true)
  await flush()
  t.mock.timers.tick(3000)
  await flush()
  const diagnostic = reports.at(-1)!.diagnostic as Frame
  assert.match(String(diagnostic.ref), /^ERR-[0-9A-F]{16}$/)
  assert.deepEqual(diagnostic, {
    ref: diagnostic.ref,
    code: 'UPDATE_INSTALL',
    updateStep: 'git_ref',
    http: 429
  })
  assert.ok(state.message.includes(String(diagnostic.ref)))
  assert.match(state.message, /HTTP 429/)
  assert.doesNotMatch(JSON.stringify([reports, state]), /private-text/)
  options.failure = undefined
  client.request(state.current, version, 'retry')
  await flush()
  assert.equal(state.status, 'ready')
  assert.equal(reports.at(-1)?.diagnostic, undefined)
})

test('两中心同时推送同一版只下载和安装一次，重载前拒绝再次安装', async (t) => {
  const a = setup(t)
  const b = setup(t, a.queue)
  a.client.offer(version, true, true)
  b.client.offer(version, true, true)
  await flush()
  assert.equal(a.state.status, 'ready')
  assert.equal(b.requests.length, 0)
  assert.equal(b.reports.at(-1)?.managed, true)
  assert.equal(b.reports.at(-1)?.percent, 0)
  b.client.offer(version, true, false)
  b.client.request(b.state.current, version, 'manual')
  t.mock.timers.tick(3000)
  await flush()
  a.worker.close()
  b.client.offer(version, true, true)
  await flush()
  t.mock.timers.tick(3000)
  assert.equal(a.installs.length, 1)
  assert.equal(b.installs.length, 0)
  assert.equal(b.requests.length, 0)
})

test('一个中心断线或关闭自动更新，另一个中心独立接管且拒绝旧连接分片', async (t) => {
  const a = setup(t)
  const b = setup(t, a.queue)
  const c = setup(t, a.queue)
  a.client.offer(version, true, true)
  b.client.offer(version, true, true)
  c.client.offer(version, true, false)
  await flush()
  t.mock.timers.tick(2500)
  a.worker.close()
  await flush()
  assert.equal(b.state.status, 'ready')
  t.mock.timers.tick(500)
  assert.equal(a.installs.length + b.installs.length, 0)
  c.publisher.setAutoUpdate(false)
  c.publisher.permit('once', true)
  c.client.request(c.state.current, version, 'once')
  b.client.offer(version, true, false)
  c.client.receive({ sid: b.requests[0].sid, error: true })
  await flush()
  assert.equal(c.requests[0].sid, 'once')
  assert.equal(c.state.status, 'ready')
  t.mock.timers.tick(3000)
  assert.equal(c.installs.length, 1)
  assert.equal(b.installs.length, 0)
})

test('优先新版，验签失败后原中心重新下载，不混用两端数据或诊断', async (t) => {
  const a = setup(t)
  const b = setup(t, a.queue, release.signed('0.11.0'))
  a.client.offer(version, true, true)
  await flush()
  const sid = a.requests[0].sid
  b.options.receive = (p) =>
    b.client.receive(p.index === 1 ? { ...p, body: Buffer.from('bad').toString('base64') } : p)
  b.client.offer('0.11.0', true, true)
  await flush()
  assert.equal(b.state.status, 'error')
  assert.equal(a.queue.current, a.state)
  t.mock.timers.tick(2000)
  await flush()
  assert.equal(a.state.status, 'ready')
  assert.notEqual(a.requests.at(-1)?.sid, sid)
  assert.ok(!a.reports.some((r) => r.status === 'error'))
  t.mock.timers.tick(3000)
  assert.deepEqual(a.installs[0].data, signed)
  assert.equal(b.installs.length, 0)
})

test('排队的手动许可超时后不再下载，必须用新的单次许可重试', async (t) => {
  const a = setup(t)
  const b = setup(t, a.queue)
  a.options.idle = false
  a.client.offer(version, true, true)
  b.publisher.setAutoUpdate(false)
  b.client.offer(version, true, false)
  b.publisher.permit('old', true)
  b.client.request(b.state.current, version, 'old')
  await flush()
  t.mock.timers.tick(12000)
  a.worker.close()
  await flush()
  assert.equal(b.requests.length, 0)
  assert.equal(b.state.status, 'error')
  b.publisher.permit('new', true)
  b.client.request(b.state.current, version, 'new')
  await flush()
  assert.equal(b.requests[0].sid, 'new')
  t.mock.timers.tick(3000)
  assert.equal(b.installs.length, 1)
})

test('较新签名包取代等待中的版本，安装中来源断开也须等安装器返回才可重试', async (t) => {
  const a = setup(t)
  const higher = release.signed('0.11.0')
  const b = setup(t, a.queue, higher)
  a.client.offer(version, true, true)
  await flush()
  let rejectInstall!: (err: Error) => void
  b.options.installing = new Promise<void>((_, reject) => {
    rejectInstall = reject
  })
  b.client.offer('0.11.0', true, true)
  await flush()
  t.mock.timers.tick(3000)
  assert.equal(a.installs.length, 0)
  assert.deepEqual(b.installs[0].data, higher)
  b.worker.close()
  assert.equal(b.installs[0].idle(), false)
  t.mock.timers.tick(6000)
  await flush()
  assert.equal(a.queue.current, b.state)
  assert.equal(a.installs.length, 0)
  rejectInstall(Error('安装中止'))
  await flush()
  assert.equal(a.state.status, 'ready')
  t.mock.timers.tick(3000)
  assert.equal(a.installs.length, 1)
})

test('中心关闭自动更新后，仅在收到单台指令时下载并等空闲三秒安装', async (t) => {
  const { state, client, publisher, options, requests, installs } = setup(t)
  publisher.setAutoUpdate(false)
  assert.equal(publisher.version, version)
  client.offer(version, true, false)
  await flush()
  assert.equal(state.offered, version)
  assert.equal(state.mode, 'center')
  assert.equal(requests.length, 0)
  options.idle = false
  publisher.permit('target', true)
  client.request(state.current, version, 'target')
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
  options.idle = true
  client.idleChanged()
  t.mock.timers.tick(3000)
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
    client.offer(value, true, true)
  }
  state.current = ''
  state.offered = ''
  client.offer(version, true, true)
  await flush()
  assert.equal(requests.length, 0)
  assert.equal(state.status, 'idle')
})

test('自动安装要求连续空闲三秒，忙碌后重新计时，断开连接后立即失效', async (t) => {
  const { client, installs, options, worker } = setup(t)
  client.offer(version, true, true)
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

test('收到相同策略的能力重发和手动请求不会重复开始，自动改为关闭会取消', async (t) => {
  const { client, installs, requests, state } = setup(t)
  client.offer(version, true, true)
  await flush()
  const count = requests.length
  client.offer(version, true, true)
  client.request(state.current, version, 'duplicate')
  assert.equal(state.status, 'ready')
  client.offer(version, true, false)
  t.mock.timers.tick(4000)
  assert.equal(installs.length, 0)
  assert.equal(state.status, 'idle')
  assert.equal(requests.length, count)
})

for (const action of ['关闭更新', '断开连接']) {
  test('自动安装前' + action + '会取消定时任务', async (t) => {
    const { worker, client, installs, state } = setup(t)
    client.offer(version, true, true)
    await flush()
    assert.equal(state.status, 'ready')
    if (action === '断开连接') worker.close()
    else client.offer(version, true, false)
    t.mock.timers.tick(60_000)
    assert.equal(installs.length, 0)
    client.idleChanged()
    t.mock.timers.tick(3000)
    assert.equal(installs.length, 0)
  })
}

test('下载中断会超时，重新拉取时忽略上次的迟到分片', async (t) => {
  const { client, state, requests, options, installs } = setup(t)
  let delayed: Frame | undefined
  options.receive = (frame) => {
    if (frame.index === 1) delayed = frame
    else client.receive(frame)
  }
  client.offer(version, true, true)
  await flush()
  assert.ok(delayed)
  t.mock.timers.tick(30_000)
  assert.equal(state.status, 'error')
  assert.equal(state.percent, 0)
  assert.equal(installs.length, 0)
  options.receive = (frame) => client.receive(frame)
  client.request(state.current, version, 'retry')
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
        else client.offer(version, true, false)
      }
      client.receive(frame)
    }
    client.offer(version, true, true)
    await flush()
    t.mock.timers.tick(60_000)
    assert.equal(requests.length, 2)
    assert.equal(installs.length, 0)
    client.idleChanged()
    t.mock.timers.tick(3000)
    assert.equal(installs.length, 0)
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
    client.offer(version, true, true)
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
  client.offer('1.0.0', true, true)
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

test('不支持统一更新的旧中心和无效策略无法触发自动或手动安装', async (t) => {
  const { state, client, requests, installs, reports } = setup(t)
  for (const policy of [undefined, 'auto', 1, {}]) {
    client.offer(version, true, policy)
    client.request(state.current, version, 'request')
  }
  await flush()
  assert.equal(state.mode, 'off')
  assert.equal(requests.length, 0)
  assert.equal(reports.at(-1)?.enabled, false)
  assert.equal(reports.at(-1)?.managed, false)
  assert.equal(installs.length, 0)
})

test('中心指令核对当前版本和目标，重复指令不重装，错误详情留在本机', async (t) => {
  const { state, client, requests, reports, installs, options } = setup(t)
  client.offer(version, true, false)
  client.request('0.9.8', version, 'old')
  client.request(state.current, '0.11.0', 'future')
  client.request(state.current, undefined, 'empty')
  await flush()
  assert.equal(requests.length, 0)
  for (const r of reports)
    assert.deepEqual(
      { ...r, sid: '' },
      {
        kind: 'deviceStatus',
        sid: '',
        version: state.current,
        enabled: true,
        managed: true,
        sourceUpdates: true,
        canSwitchSource: true,
        status: 'idle',
        percent: 0
      }
    )
  const receive = options.receive
  options.receive = (frame) => client.receive({ ...frame, error: true })
  client.request(state.current, version, 'first')
  await flush()
  assert.equal(state.status, 'error')
  assert.equal(reports.at(-1)?.status, 'error')
  assert.equal('message' in reports.at(-1)!, false)
  options.receive = receive
  t.mock.timers.tick(2100)
  client.request(state.current, version, 'retry')
  client.request(state.current, version, 'duplicate')
  await flush()
  assert.equal(state.status, 'ready')
  const count = requests.length
  client.offer(version, true, true)
  await flush()
  t.mock.timers.tick(3000)
  assert.equal(installs.length, 1)
  assert.equal(requests.length, count)
  assert.equal(requests.filter((r) => r.sid === 'duplicate').length, 0)
})

test('关闭自动更新后拒绝未批准、过期及不匹配的下载，只允许一次指定请求', async (t) => {
  const { publisher, options } = setup(t)
  const replies: Frame[] = []
  options.receive = (p) => replies.push(p)
  const pull = (sid: string) =>
    publisher.serve({ kind: 'releaseGet', sid, index: 0, offset: 0, version })
  publisher.setAutoUpdate(false)
  pull('unsolicited')
  publisher.permit('expired', true)
  t.mock.timers.tick(12000)
  pull('expired')
  publisher.permit('once', true)
  pull('other')
  pull('once')
  t.mock.timers.tick(3000)
  pull('again')
  await flush()
  assert.deepEqual(
    replies.map((r) => r.error),
    [true, true, true, undefined, true]
  )
})

test('连续切换策略会撤销挂起包，再开启后可立即重新拉取，旧分片不再生效', async (t) => {
  const { client, publisher, installs, requests, options, state } = setup(t)
  let stale: Frame | undefined
  const receive = options.receive
  options.receive = (frame) => {
    stale = frame
  }
  client.offer(version, true, true)
  await flush()
  assert.ok(stale)
  publisher.setAutoUpdate(false)
  client.offer(version, true, false)
  assert.equal(state.status, 'idle')
  publisher.setAutoUpdate(true)
  options.receive = receive
  client.offer(version, true, true)
  client.receive(stale)
  await flush()
  assert.equal(state.status, 'ready')
  assert.notEqual(requests[0].sid, requests[1].sid)
  t.mock.timers.tick(3000)
  assert.equal(installs.length, 1)
})

test('版本变动或缺失策略会取消已经就绪的自动安装，静默旧中心不会收到状态', async (t) => {
  const { client, state, reports, installs } = setup(t)
  client.offer(version)
  await flush()
  assert.equal(reports.length, 0)
  client.offer(version, true, true)
  await flush()
  assert.equal(state.status, 'ready')
  client.offer('0.20.0', true, true)
  assert.equal(state.status, 'idle')
  assert.equal(state.mode, 'off')
  assert.equal(state.offered, version)
  t.mock.timers.tick(3000)
  assert.equal(installs.length, 0)
})

test('安装开始后仍在等待安装器检查时，中心关闭自动更新会使空闲验证失效', async (t) => {
  const { client, installs } = setup(t)
  client.offer(version, true, true)
  await flush()
  t.mock.timers.tick(3000)
  assert.equal(installs.length, 1)
  assert.equal(installs[0].idle(), true)
  client.offer(version, true, false)
  assert.equal(installs[0].idle(), false)
})
