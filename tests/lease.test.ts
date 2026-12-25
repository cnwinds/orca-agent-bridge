import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { connect } from 'node:tls'
import { once } from 'node:events'
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { NativeLease } from '../src/native/lease.ts'
import { cleanCatalog } from '../src/core/models.ts'
import type { Provider } from '../src/protocol.ts'
import { gate, openPi } from './pi-fixture.ts'

const fiveMinutes = 300000
async function until(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return
    await wait(5)
  }
  assert.fail('等待连接状态变化超时')
}
const catalog = (...ids: string[]) => cleanCatalog({ data: ids.map((model) => ({ model })) })

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-lease-'))
  const path = join(dir, 'route.json')
  const route = () => JSON.parse(readFileSync(path, 'utf8'))
  const sockets: { destroy(): void }[] = []
  const calls = {
    started: [] as [Provider, string][],
    released: 0,
    closed: [] as string[],
    canReplace: true,
    notices: [] as string[],
    sent: [] as string[],
    pending: undefined as Promise<void> | undefined,
    holdStart: undefined as Promise<void> | undefined,
    respond: true
  }
  const lease = new NativeLease(dir, {
    windows: { pi: catalog('team/one', 'team/two'), codex: catalog('gpt') },
    workspace: process.cwd(),
    fullAccess: false,
    canReplace: () => calls.canReplace,
    start: async (model, provider, isCurrent) => {
      calls.started.push([provider, model])
      await calls.holdStart
      if (!isCurrent()) throw Error('启动已取消')
      lease.ready(model)
    },
    send: async (text, _effort, _model, isCurrent) => {
      await calls.pending
      if (!isCurrent()) throw Error('发送已取消')
      calls.sent.push(text)
      if (calls.respond) lease.event({ type: 'complete', text: '完成' })
    },
    cancel: () => {},
    rejected: (reason) => calls.notices.push(reason),
    release: () => {
      assert.equal(lease.claimed, false)
      calls.released++
    },
    closed: (reason) => calls.closed.push(reason)
  })
  t.after(() => {
    lease.close()
    for (const socket of sockets) socket.destroy()
    rmSync(dir, { recursive: true, force: true })
  })
  await lease.listen()
  async function open(launch?: string[]) {
    const chat = await openPi(route(), launch)
    sockets.push(chat.socket)
    return chat
  }
  async function refused(line: (token: string) => string) {
    const { port, certificate, token } = route()
    const socket = connect({ port, ca: certificate, host: '127.0.0.1', rejectUnauthorized: true })
    sockets.push(socket)
    let reply = ''
    socket.on('data', (chunk) => (reply += chunk.toString()))
    socket.on('error', () => {})
    await once(socket, 'secureConnect')
    const closed = once(socket, 'close')
    socket.write(line(token) + '\n')
    await closed
    assert.equal(reply, '', '未授权的连接不能收到握手确认')
  }
  return { calls, lease, path, route, open, refused }
}

test('授权续期跨过首个五分钟，目录探测不占用会话，空闲窗口可接替', { timeout: 10000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  const { calls, lease, path, route, open } = await fixture(t)
  const initial = route()
  assert.deepEqual(initial.windows, ['pi'])
  const first = await open()
  assert.equal((await first.prompt('一')).content, '完成')
  t.mock.timers.tick(fiveMinutes + 5000)
  assert.equal(route().token, initial.token)
  assert.ok(route().expires > Date.now() && route().expires <= Date.now() + fiveMinutes)
  const probe = await open(['--mode', 'rpc', '--no-session'])
  assert.equal((await probe.models()).length, 3)
  assert.equal((await probe.rpc('prompt', { message: '探测' })).success, false)
  const second = await open()
  assert.equal(calls.released, 0, '打开窗口和读取列表不影响正在使用的会话')
  await second.prompt('二')
  await until(() => first.socket.destroyed)
  assert.equal(calls.released, 1)
  assert.equal(lease.claimed, true)
  second.socket.destroy()
  await until(() => !lease.claimed)
  assert.equal(calls.released, 2)
  const third = await open()
  await third.prompt('三')
  assert.deepEqual(calls.closed, [])
  lease.close()
  t.mock.timers.tick(fiveMinutes)
  assert.deepEqual(calls.closed, [''])
  assert.equal(existsSync(path), false)
})

test('新窗口不能接替启动中、异步核对中、正在执行或等待审批的会话', { timeout: 10000 }, async (t) => {
  const { calls, lease, open } = await fixture(t)
  const first = await open()
  const other = await open()
  const denied = async () => assert.match((await other.prompt('抢占')).errorMessage, /等待审批/)
  const starting = gate()
  calls.holdStart = starting.promise
  calls.respond = false
  const sending = gate()
  calls.pending = sending.promise
  const result = first.prompt('一')
  await until(() => calls.started.length === 1)
  await denied()
  starting.resolve()
  await wait(20)
  await denied()
  calls.canReplace = false
  sending.resolve()
  await until(() => calls.sent.length === 1)
  await denied()
  assert.equal(calls.notices.length, 3)
  assert.equal(calls.released, 0)
  assert.equal(calls.started.length, 1)
  lease.event({ type: 'complete', text: '完成' })
  assert.equal((await result).content, '完成')
  Object.assign(calls, { canReplace: true, respond: true })
  // 之前被拒绝的窗口仍然可用，直接重发即可。
  assert.equal((await other.prompt('重试')).content, '完成')
  assert.equal(calls.released, 1)
  assert.equal(calls.started.length, 2)
})

test('旧窗口异步启动返回时不能认领新会话', { timeout: 10000 }, async (t) => {
  const { calls, lease, open } = await fixture(t)
  const starting = gate()
  calls.holdStart = starting.promise
  const first = await open()
  first.prompt('一').catch(() => {})
  await until(() => calls.started.length === 1)
  first.socket.destroy()
  await until(() => !lease.claimed)
  calls.holdStart = undefined
  const second = await open()
  await second.prompt('二')
  starting.resolve()
  await wait(20)
  await second.prompt('三')
  assert.deepEqual(calls.sent, ['二', '三'])
  assert.equal(calls.started.length, 2)
  assert.deepEqual(calls.closed, [])
})

test('连接中断后的旧请求不能再次发送', { timeout: 10000 }, async (t) => {
  const { calls, lease, open } = await fixture(t)
  const sending = gate()
  calls.pending = sending.promise
  const first = await open()
  first.prompt('旧').catch(() => {})
  await until(() => calls.started.length === 1)
  await wait(20)
  first.socket.destroy()
  await until(() => !lease.claimed)
  const second = await open()
  const next = second.prompt('新')
  await until(() => calls.started.length === 2)
  sending.resolve()
  assert.equal((await next).content, '完成')
  assert.deepEqual(calls.sent, ['新'])
  lease.close('中心已断开。')
  await until(() => second.socket.destroyed)
  assert.deepEqual(calls.closed, ['中心已断开。'])
})

test('同一窗口可换到其他服务，会话意外结束后窗口仍能继续使用', { timeout: 10000 }, async (t) => {
  const { calls, lease, open } = await fixture(t)
  const chat = await open()
  await chat.prompt('一')
  await chat.select('🔗 Codex · gpt')
  await chat.prompt('二')
  assert.equal(chat.socket.destroyed, false)
  assert.equal(calls.released, 1)
  lease.end('中心会话已超时。')
  assert.equal(lease.claimed, false)
  assert.equal(calls.released, 2)
  await chat.prompt('三')
  assert.deepEqual(calls.started, [
    ['pi', 'team/one'],
    ['codex', 'gpt'],
    ['codex', 'gpt']
  ])
  calls.respond = false
  const running = chat.prompt('四')
  await until(() => calls.sent.length === 4)
  lease.end('中心会话已超时。')
  assert.equal((await running).errorMessage, '中心会话已超时。')
  assert.equal(chat.socket.destroyed, false)
})

test('更换目录不影响打开的窗口，已撤回的模型不能再使用', { timeout: 10000 }, async (t) => {
  const { calls, lease, open, route } = await fixture(t)
  const { token } = route()
  const chat = await open()
  lease.update({ codex: catalog('gpt') })
  assert.match((await chat.prompt('一')).errorMessage, /未授权使用该模型/)
  assert.deepEqual(calls.started, [])
  assert.equal(lease.offers('pi', 'team/one'), false)
  await chat.select('🔗 Codex · gpt')
  await chat.prompt('二')
  assert.equal((await (await open()).models()).length, 1)
  assert.equal(route().token, token)
})

test('旧实例续期或切换权限时不覆盖新的路由，不删除新令牌', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  const next = { token: '新的实例' }
  const one = await fixture(t)
  writeFileSync(one.path, JSON.stringify(next))
  t.mock.timers.tick(fiveMinutes)
  assert.equal(one.calls.closed.length, 1)
  assert.deepEqual(one.route(), next)
  const two = await fixture(t)
  writeFileSync(two.path, JSON.stringify(next))
  assert.throws(() => two.lease.changeAccess(true))
  assert.equal(two.lease.fullAccess, false)
  assert.equal(two.calls.closed.length, 1)
  assert.deepEqual(two.route(), next)
})

test('握手只接受 Pi 参数和正确令牌', { timeout: 10000 }, async (t) => {
  const { refused, open, calls } = await fixture(t)
  for (const line of [
    (token: string) => token,
    (token: string) => 'agy ' + token,
    (token: string) => 'catalog ' + token,
    (token: string) => 'cursor ["acp"] ' + token,
    (token: string) => 'pi {} ' + token,
    (token: string) => 'pi [1] ' + token,
    (token: string) => 'pi []' + token,
    (token: string) => 'pi [] ' + 'x'.repeat(token.length)
  ])
    await refused(line)
  await (await open()).prompt('一')
  assert.equal(calls.sent.length, 1)
})
