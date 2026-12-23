import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { connect, type TLSSocket } from 'node:tls'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { NativeLease } from '../src/native/lease.ts'

const cwd = process.cwd()
const start = { cwd, sandbox: 'danger-full-access', approvalPolicy: 'never' }
const turn = {
  input: [{ type: 'text', text: '测试' }],
  sandboxPolicy: { type: 'dangerFullAccess' },
  approvalPolicy: 'never'
}
const fiveMinutes = 300000
async function until(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return
    await wait(5)
  }
  assert.fail('等待原生连接状态变化超时')
}
async function fixture(t: TestContext, continuous = true) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-lease-'))
  const path = join(dir, 'route.json')
  const route = () => JSON.parse(readFileSync(path, 'utf8'))
  const connections: TLSSocket[] = []
  const calls = {
    started: 0,
    released: 0,
    closed: 0,
    canReplace: true,
    notices: [] as string[],
    sent: 0,
    accepted: 0,
    pending: undefined as Promise<void> | undefined,
    holdStart: false
  }
  const lease = new NativeLease(dir, {
    workspace: cwd,
    model: '',
    fullAccess: true,
    continuous: continuous
      ? {
          canReplace: () => calls.canReplace,
          release: () => {
            assert.equal(lease.claimed, false)
            calls.released++
            lease.event({ type: 'closed', text: '' })
          }
        }
      : undefined,
    start: async (_model, isCurrent) => {
      calls.started++
      if (calls.holdStart) await calls.pending
      if (!isCurrent()) throw Error('启动已取消')
      lease.ready('test-model')
    },
    rejected: (reason) => calls.notices.push(reason),
    send: async (_text, _effort, _model, isCurrent) => {
      calls.sent++
      await calls.pending
      if (!isCurrent()) throw Error('发送已取消')
      calls.accepted++
    },
    cancel: () => {},
    release: () => {
      calls.closed++
    }
  })
  t.after(() => {
    lease.close()
    for (const socket of connections) socket.destroy()
    rmSync(dir, { recursive: true, force: true })
  })
  await lease.listen()
  async function window(catalog = false) {
    const { port, certificate, token } = route()
    const socket = connect({ port, ca: certificate, host: '127.0.0.1', rejectUnauthorized: true })
    connections.push(socket)
    await once(socket, 'secureConnect')
    const input = createInterface({ input: socket })[Symbol.asyncIterator]()
    socket.write((catalog ? 'catalog ' : '') + token + '\n')
    assert.equal((await input.next()).value, 'OK')
    let seq = 0
    function request(method: string, params: object) {
      socket.write(JSON.stringify({ id: ++seq, method, params }) + '\n')
      return seq
    }
    async function rpc(method: string, params: object = {}) {
      const id = request(method, params)
      for (;;) {
        const line = await input.next()
        assert.ok(!line.done)
        const event = JSON.parse(line.value)
        if (event.id === id) return event
      }
    }
    assert.ok((await rpc('initialize')).result)
    return { socket, rpc, request }
  }
  return { calls, lease, path, route, window }
}

test(
  '自动授权续期跨过首个五分钟，空闲窗口可接替，断开和取消订阅后仍能继续使用',
  { timeout: 10000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
    const { calls, lease, path, route, window } = await fixture(t)
    const initial = route()
    const first = await window()
    assert.ok((await first.rpc('thread/start', start)).result)
    t.mock.timers.tick(fiveMinutes + 5000)
    assert.equal(route().token, initial.token)
    assert.ok(route().expires > Date.now() && route().expires <= Date.now() + fiveMinutes)
    const probe = await window(true)
    assert.ok((await probe.rpc('model/list')).result)
    assert.ok((await probe.rpc('thread/start', start)).error)
    const second = await window()
    assert.ok((await second.rpc('thread/start', { ...start, cwd: join(cwd, 'other') })).error)
    assert.ok((await second.rpc('thread/start', { ...start, approvalPolicy: 'on-request' })).error)
    assert.equal(calls.released, 0)
    const threadId = (await second.rpc('thread/start', start)).result.thread.id
    assert.ok(threadId)
    await until(() => first.socket.destroyed)
    assert.equal(calls.released, 1)
    assert.equal(lease.claimed, true)
    assert.ok((await second.rpc('thread/unsubscribe', { threadId })).result)
    assert.equal(lease.claimed, false)
    assert.equal(calls.released, 2)
    const third = await window()
    assert.ok((await third.rpc('thread/start', start)).result)
    third.socket.destroy()
    await until(() => !lease.claimed)
    assert.equal(calls.released, 3)
    assert.equal(calls.closed, 0)
    lease.close()
    t.mock.timers.tick(fiveMinutes)
    assert.equal(calls.closed, 1)
    assert.equal(existsSync(path), false)
  }
)
test('新窗口不能接替启动中、异步核对中、正在执行或等待审批的会话', { timeout: 10000 }, async (t) => {
  const { calls, lease, window } = await fixture(t)
  const first = await window()
  let resume!: () => void
  calls.pending = new Promise((resolve) => (resume = resolve))
  calls.holdStart = true
  const starting = first.rpc('thread/start', start)
  await until(() => calls.started === 1)
  assert.ok((await (await window()).rpc('thread/start', start)).error)
  resume()
  const threadId = (await starting).result.thread.id
  calls.pending = new Promise((resolve) => (resume = resolve))
  const sending = first.rpc('turn/start', { threadId, ...turn })
  await until(() => calls.sent === 1)
  assert.ok((await (await window()).rpc('thread/start', start)).error)
  calls.canReplace = false
  resume()
  assert.ok((await sending).result)
  assert.ok((await (await window()).rpc('thread/start', start)).error)
  assert.equal(calls.notices.length, 3)
  assert.match(calls.notices[0], /等待审批/)
  assert.equal(calls.released, 0)
  assert.equal(calls.started, 1)
  lease.event({ type: 'complete', text: '完成' })
  calls.canReplace = true
  assert.ok((await (await window()).rpc('thread/start', start)).result)
  assert.equal(calls.released, 1)
  assert.equal(calls.started, 2)
})
test('旧窗口异步启动返回时不能认领新线程或关闭新会话', { timeout: 10000 }, async (t) => {
  const { calls, lease, window } = await fixture(t)
  let resume!: () => void
  calls.holdStart = true
  calls.pending = new Promise((resolve) => (resume = resolve))
  const first = await window()
  first.request('thread/start', start)
  await until(() => calls.started === 1)
  first.socket.destroy()
  await until(() => !lease.claimed)
  calls.holdStart = false
  const second = await window()
  const threadId = (await second.rpc('thread/start', start)).result.thread.id
  resume()
  assert.ok((await second.rpc('turn/start', { threadId, ...turn })).result)
  assert.equal(calls.closed, 0)
  assert.equal(lease.claimed, true)
})
test('旧实例续期时不覆盖新的路由或删除新令牌', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  const { path, calls, route } = await fixture(t)
  writeFileSync(path, JSON.stringify({ token: '新的实例' }))
  t.mock.timers.tick(fiveMinutes)
  assert.equal(calls.closed, 1)
  assert.deepEqual(route(), { token: '新的实例' })
})
test('手动授权仍只能开始一次，关闭后不自动续期', { timeout: 10000 }, async (t) => {
  const { path, calls, window } = await fixture(t, false)
  const first = await window()
  const threadId = (await first.rpc('thread/start', start)).result.thread.id
  assert.ok((await (await window()).rpc('thread/start', start)).error)
  assert.ok((await first.rpc('thread/unsubscribe', { threadId })).result)
  assert.equal(calls.started, 1)
  assert.equal(calls.closed, 1)
  assert.equal(existsSync(path), false)
})

test('连接中断后的旧请求不能再次发送，撤销后保留的保护标记不会续期', { timeout: 10000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  const { calls, lease, window, route } = await fixture(t)
  const first = await window()
  const firstId = (await first.rpc('thread/start', start)).result.thread.id
  let resume!: () => void
  calls.pending = new Promise((resolve) => (resume = resolve))
  first.request('turn/start', { threadId: firstId, ...turn })
  await until(() => calls.sent === 1)
  first.socket.destroy()
  await until(() => !lease.claimed)
  const second = await window()
  const threadId = (await second.rpc('thread/start', start)).result.thread.id
  resume()
  assert.ok((await second.rpc('turn/start', { threadId, ...turn })).result)
  assert.equal(calls.accepted, 1)
  lease.close('中心已断开。')
  await until(() => second.socket.destroyed)
  assert.equal(lease.claimed, false)
  assert.equal(calls.released, 1)
  assert.equal(calls.closed, 1)
  t.mock.timers.tick(fiveMinutes * 2)
  assert.deepEqual(route(), { workspace: cwd, expires: 0 })
})
