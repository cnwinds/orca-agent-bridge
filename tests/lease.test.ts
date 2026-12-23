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
import { cleanCatalog } from '../src/core/models.ts'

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
const codexCatalog = cleanCatalog({ data: [{ model: 'test-model' }] })
const agyCatalog = cleanCatalog({ data: [{ model: 'gemini-helium' }] })
async function fixture(t: TestContext, continuous = true, service?: 'agy' | 'both', fullAccess = true) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-lease-'))
  const path = join(dir, 'route.json')
  const route = () => JSON.parse(readFileSync(path, 'utf8'))
  const connections: TLSSocket[] = []
  const calls = {
    started: 0,
    providers: [] as { model: string; agy: boolean }[],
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
    ...(service ? { agyVersion: '1.6.3', catalog: service === 'both' ? codexCatalog : agyCatalog } : {}),
    ...(service === 'both' ? { agyCatalog } : {}),
    model: '',
    fullAccess,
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
    start: async (model, isCurrent, agy) => {
      calls.started++
      calls.providers.push({ model, agy })
      if (calls.holdStart) await calls.pending
      if (!isCurrent()) throw Error('启动已取消')
      lease.ready(agy ? agyCatalog.model : codexCatalog.model)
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
  async function channel() {
    const { port, certificate, token } = route()
    const socket = connect({ port, ca: certificate, host: '127.0.0.1', rejectUnauthorized: true })
    connections.push(socket)
    await once(socket, 'secureConnect')
    return { socket, token }
  }
  async function refused(prefix: string) {
    const { socket, token } = await channel()
    let reply = ''
    socket.on('data', (chunk) => {
      reply += chunk.toString()
    })
    socket.on('error', (e) => {
      assert.equal((e as NodeJS.ErrnoException).code, 'ECONNRESET')
    })
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    socket.write(prefix + token + '\n')
    await closed
    assert.equal(reply, '', '未授权的连接不能收到握手确认')
  }
  async function window(kind: boolean | 'agy' | 'agy-full' = false) {
    const { socket, token } = await channel()
    const agy = typeof kind === 'string'
    const input = createInterface({ input: socket })[Symbol.asyncIterator]()
    socket.write((agy ? kind + ' ' : kind ? 'catalog ' : '') + token + '\n')
    assert.equal((await input.next()).value, 'OK')
    let seq = 0
    function request(method: string, params: object) {
      socket.write(
        JSON.stringify({ ...(agy ? { jsonrpc: '2.0' } : {}), id: ++seq, method, params }) + '\n'
      )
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
    assert.ok((await rpc('initialize', agy ? { protocolVersion: 1 } : {})).result)
    return { socket, rpc, request }
  }
  return { calls, lease, path, route, window, refused }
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
test(
  '双服务共享一个授权，按窗口隔离模型，空闲时可在 Codex 和 Antigravity 之间接替',
  { timeout: 10000 },
  async (t) => {
    const { window, calls, lease, route } = await fixture(t, true, 'both')
    const initial = route()
    assert.equal(initial.agyVersion, '1.6.3')
    assert.equal(initial.both, true)
    const codex = await window()
    assert.deepEqual(
      (await codex.rpc('model/list')).result.data.map((r: { model: string }) => r.model),
      [codexCatalog.model]
    )
    assert.ok((await codex.rpc('thread/start', { ...start, model: agyCatalog.model })).error)
    assert.ok((await codex.rpc('thread/start', { ...start, model: codexCatalog.model })).result)
    const limited = await window('agy')
    const probe = (await limited.rpc('session/new', { cwd, mcpServers: [] })).result
    const prompt = [{ type: 'text', text: '测试' }]
    assert.ok((await limited.rpc('session/prompt', { sessionId: probe.sessionId, prompt })).error)
    const agy = await window('agy-full')
    const { sessionId, models } = (await agy.rpc('session/new', { cwd, mcpServers: [] })).result
    assert.deepEqual(
      models.availableModels.map((r: { modelId: string }) => r.modelId),
      [agyCatalog.model]
    )
    assert.ok((await agy.rpc('session/set_model', { sessionId, modelId: codexCatalog.model })).error)
    assert.deepEqual(calls.providers, [{ model: codexCatalog.model, agy: false }])
    calls.canReplace = false
    assert.ok((await agy.rpc('session/prompt', { sessionId, prompt })).error)
    assert.equal(calls.released, 0)
    calls.canReplace = true
    const response = agy.rpc('session/prompt', { sessionId, prompt })
    await until(() => calls.accepted === 1 && codex.socket.destroyed)
    assert.equal(calls.released, 1)
    lease.event({ type: 'complete', text: '完成' })
    assert.equal((await response).result.stopReason, 'end_turn')
    const next = await window()
    assert.ok((await next.rpc('thread/start', { ...start, model: codexCatalog.model })).result)
    await until(() => agy.socket.destroyed)
    assert.deepEqual(calls.providers, [
      { model: codexCatalog.model, agy: false },
      { model: agyCatalog.model, agy: true },
      { model: codexCatalog.model, agy: false }
    ])
    assert.equal(calls.released, 2)
    assert.equal(calls.closed, 0)
    assert.equal(lease.claimed, true)
    assert.equal(route().token, initial.token)
  }
)
test('单服务即使持有正确令牌也拒绝另一协议握手，不影响本服务', { timeout: 10000 }, async (t) => {
  const codex = await fixture(t)
  await codex.refused('agy ')
  await codex.refused('agy-full ')
  assert.ok((await (await codex.window()).rpc('thread/start', start)).result)
  const agy = await fixture(t, true, 'agy', false)
  assert.equal(agy.route().both, false)
  await agy.refused('')
  await agy.refused('catalog ')
  const chat = await agy.window('agy')
  const { sessionId, models } = (await chat.rpc('session/new', { cwd, mcpServers: [] })).result
  assert.equal(models.currentModelId, agyCatalog.model)
  const response = chat.rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: '测试' }] })
  await until(() => agy.calls.accepted === 1)
  agy.lease.event({ type: 'complete', text: '完成' })
  assert.equal((await response).result.stopReason, 'end_turn')
  assert.deepEqual(agy.calls.providers, [{ model: agyCatalog.model, agy: true }])
})
