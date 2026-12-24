import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { connect, type TLSSocket } from 'node:tls'
import { Controller, type Services } from '../src/core/controller.ts'
import { Hub, type SecretStore, type Link } from '../src/core/transport.ts'
import type { Action, State } from '../src/protocol.ts'

const policy = (grantId: string | undefined, fullAccess: boolean): Action => {
  assert.ok(grantId)
  return { type: 'setFullAccess', grantId, fullAccess }
}
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((ready) => {
    resolve = ready
  })
  return { promise, resolve }
}
function memory(): SecretStore {
  const m = new Map<string, string>()
  return {
    get: async (key) => m.get(key) ?? null,
    set: async (key, value) => {
      m.set(key, value)
    },
    delete: async (key) => {
      m.delete(key)
    }
  }
}

// 模拟中心的模型响应，执行器、工作区校验、文件预览、原生握手和配对都使用实际实现。
async function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-permission-')))
  const w = { id: 'project', path: join(root, 'project'), name: '本机项目' }
  mkdirSync(w.path)
  const source = join(root, 'launcher'),
    directory = join(root, 'native')
  writeFileSync(source, 'fixture')
  const route = () => JSON.parse(readFileSync(join(directory, 'route.json'), 'utf8'))
  const sockets: TLSSocket[] = []
  type Packet = Record<string, unknown>
  const received: Packet[] = []
  let link: Link
  const hub = new Hub(
    memory(),
    () => {},
    (c) => {
      link = c
      c.send({ kind: 'nativeFeatures', version: 1, agents: ['pi', 'cursor'] })
      c.onMessage((data) => {
        const packet = data as Packet
        const { kind, sid, agent, model, fullAccess } = packet
        received.push(packet)
        if (kind === 'nativeModels')
          c.send({ kind, sid, agent, catalog: { data: [{ model: 'sample' }] } })
        if (kind === 'start') c.send({ kind: 'event', sid, event: { type: 'ready', model, fullAccess } })
      })
    }
  )
  let stored: Parameters<Services['save']>[0] | undefined
  let focus = w
  const svc: Services = {
    secrets: memory(),
    getPrefs: async () => structuredClone(stored ?? {}),
    save: async (p) => {
      stored = structuredClone(p)
    },
    focus: async () => focus,
    notify: () => {},
    nativeInstall: { directory, source, digest: createHash('sha256').update('fixture').digest('hex') }
  }
  const work = new Controller({ binary: process.execPath, pluginDir: root }, svc)
  t.after(async () => {
    for (const s of sockets) s.destroy()
    await work.shutdown()
    await hub.stop()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const until = async (fn: (s: State) => boolean) => {
    for (let i = 0; i < 350; i++) {
      const s = work.snapshot()
      if (fn(s)) return s
      await sleep(20)
    }
    assert.fail('等待超时 ' + work.snapshot().error)
  }
  const act = async (a: Action) => {
    const s = await work.act(a)
    assert.equal(s.error, '', a.type + ' ' + s.error)
    return s
  }
  await hub.start('127.0.0.1', 0, '中心')
  await work.init('test')
  await act({ type: 'pair', name: '工作机', invitation: hub.invite().invitation })
  await until((s) => s.client.status === 'pending')
  await hub.decide(hub.pending()[0].id, true)
  await until((s) => !!s.client.agents)
  await act({ type: 'prepareNative' })
  const grant = {
    host: '中心',
    workspaceId: w.id,
    workspacePath: w.path,
    model: 'sample',
    agent: 'pi' as const,
    fullAccess: false
  }
  async function window(fullAccess: boolean, verifyMismatch = false) {
    const { port, certificate, token } = route()
    const socket = connect({ host: '127.0.0.1', port, ca: certificate, rejectUnauthorized: true })
    sockets.push(socket)
    await once(socket, 'secureConnect')
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
    socket.write(token + '\n')
    assert.equal((await lines.next()).value, 'OK')
    let id = 0
    const call = async (method: string, params: object = {}) => {
      socket.write(JSON.stringify({ id: ++id, method, params }) + '\n')
      while (true) {
        const line = await lines.next()
        assert.ok(!line.done)
        const packet = JSON.parse(line.value)
        if (packet.id === id) return packet
      }
    }
    assert.ok((await call('initialize')).result)
    const start = (full: boolean) =>
      call('thread/start', {
        cwd: w.path,
        model: 'sample',
        ...(full ? { approvalPolicy: 'never', sandbox: 'danger-full-access' } : {})
      })
    if (verifyMismatch) assert.ok((await start(!fullAccess)).error)
    const reply = await start(fullAccess)
    assert.ok(reply.result, JSON.stringify(reply.error))
    const threadId = reply.result.thread.id
    const send = (text: string) =>
      call('turn/start', {
        threadId,
        input: [{ type: 'text', text }],
        ...(fullAccess ? { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } } : {})
      })
    return { socket, send }
  }
  async function open(fullAccess: boolean, verifyMismatch = false) {
    const { socket, send } = await window(fullAccess, verifyMismatch)
    const before = received.length
    assert.ok((await send('测试')).result)
    await until(() => received.slice(before).some((r) => r.kind === 'prompt'))
    return socket
  }
  const write = (p: Packet) =>
    link.send({
      kind: 'agyTool',
      turn: p.turn,
      sid: p.sid,
      id: randomUUID(),
      tool: 'write_file',
      args: { path: 'test.txt', content: '写入' }
    })
  return {
    act,
    work,
    grant,
    open,
    window,
    until,
    route,
    received,
    svc,
    write,
    file: join(w.path, 'test.txt'),
    rules: () => stored?.automation?.rules,
    disconnect: () => link.close(),
    move: () => {
      focus = { ...w, id: 'another' }
    }
  }
}

test(
  '等待接入切换不延长单次授权，忙碌时降权中止旧通道，待审批时切换不会默认允许操作',
  { timeout: 20000 },
  async (t) => {
    const f = await fixture(t)
    const before = await f.act({ type: 'armNative', ...f.grant })
    const token = f.route().token
    const upgrade = policy(before.native.grantId, true)
    const after = await f.act(upgrade)
    assert.equal(after.native.fullAccess, true)
    assert.equal(after.native.expires, before.native.expires)
    assert.notEqual(f.route().token, token)
    assert.equal(f.route().expires, before.native.expires)
    const socket = await f.open(true, true)
    const stale = f.received.at(-1)!
    const active = f.work.snapshot()
    assert.equal(active.chat.status, 'busy')
    const oldSocket = once(socket, 'close')
    const down = f.work.act(policy(active.native.grantId, false))
    assert.equal(f.work.snapshot().chat.status, 'idle')
    const waiting = await down
    assert.equal(waiting.error, '')
    assert.equal(waiting.native.status, 'armed')
    assert.equal(waiting.native.model, 'sample')
    assert.equal(waiting.native.agent, 'pi')
    assert.equal(waiting.native.fullAccess, false)
    assert.ok(waiting.native.expires > Date.now())
    await oldSocket
    assert.ok((await f.work.act(upgrade)).error)
    await f.open(false, true)
    const now = f.received.at(-1)!
    assert.notEqual(stale.sid, now.sid)
    f.write(stale)
    f.write(now)
    const pending = await f.until((s) => !!s.chat.approval)
    const approval = pending.chat.approval!
    assert.equal(existsSync(f.file), false)
    const changed = await f.act(policy(pending.native.grantId, true))
    assert.equal(changed.native.fullAccess, true)
    assert.equal(changed.chat.approval, null)
    assert.ok((await f.work.act({ type: 'approve', id: approval.id, accept: true })).error)
    assert.equal(existsSync(f.file), false)
    assert.equal(changed.remembered.count, 0)
  }
)

test('自动授权严格保留原项目范围，等待保存时撤销不会被迟到的升权恢复', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  const s = await f.act({ type: 'armNative', ...f.grant, remember: 'project' })
  const original = f.rules()![0]
  const full = await f.act(policy(s.native.grantId, true))
  assert.deepEqual(f.rules(), [{ ...original, fullAccess: true }])
  const ask = await f.act(policy(full.native.grantId, false))
  assert.deepEqual(f.rules(), [original])
  const persist = f.svc.save
  const { promise: delay, resolve: release } = gate()
  const { promise: saving, resolve: entered } = gate()
  f.svc.save = async (p) => {
    if (p.automation?.rules[0]?.fullAccess) {
      entered()
      await delay
    }
    await persist(p)
  }
  const upgrading = f.work.act(policy(ask.native.grantId, true))
  await saving
  assert.equal(f.work.snapshot().native.fullAccess, false)
  const revoked = f.work.act({ type: 'stopChat' })
  release()
  assert.ok((await upgrading).error)
  await revoked
  assert.equal(f.work.snapshot().native.status, 'idle')
  assert.deepEqual(f.rules(), [])
})

test(
  '自动授权保存失败不升权，降权保存失败仍立即停用完全访问，恢复保存后重连拒绝旧授权',
  { timeout: 20000 },
  async (t) => {
    const f = await fixture(t)
    const s = await f.act({
      type: 'armNative',
      ...f.grant,
      agent: undefined,
      providers: ['pi', 'cursor'],
      model: '',
      remember: 'all'
    })
    const original = f.rules()![0]
    const persist = f.svc.save
    const failed = async () => {
      throw Error('模拟保存失败')
    }
    f.svc.save = failed
    const upgrade = policy(s.native.grantId, true)
    const denied = await f.work.act(upgrade)
    assert.ok(denied.error)
    assert.equal(denied.native.fullAccess, false)
    assert.deepEqual(f.rules(), [original])
    f.svc.save = persist
    const full = await f.act(upgrade)
    assert.deepEqual(f.rules(), [{ ...original, fullAccess: true }])
    f.svc.save = failed
    const down = await f.work.act(policy(full.native.grantId, false))
    assert.ok(down.error)
    assert.equal(down.native.fullAccess, false)
    assert.deepEqual(down.native.providers, ['pi', 'cursor'])
    f.svc.save = persist
    f.disconnect()
    await f.until((s) => s.client.status === 'offline')
    const armed = await f.until((s) => s.native.status === 'armed')
    assert.equal(armed.native.fullAccess, false)
    assert.deepEqual(f.rules(), [original])
    assert.ok((await f.work.act(policy(down.native.grantId, true))).error)
  }
)

test('跨项目或失效的原生会话授权不能升权', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  const armed = await f.act({ type: 'armNative', ...f.grant })
  await f.window(false)
  const active = f.work.snapshot()
  assert.equal(active.native.status, 'active')
  assert.ok((await f.work.act(policy(armed.native.grantId, true))).error)
  f.move()
  const changed = await f.work.act(policy(active.native.grantId, true))
  assert.ok(changed.error)
  assert.equal(changed.native.fullAccess, false)
  assert.equal(
    f.received.some((p) => p.fullAccess === true),
    false
  )
})

test('原生窗口等待焦点查询时优先降权，原消息不会误发到新会话', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  await f.act({ type: 'armNative', ...f.grant, fullAccess: true })
  const original = await f.window(true)
  const start = f.work.snapshot()
  const focus = f.svc.focus
  const { promise: delay, resolve: release } = gate()
  const { promise: checking, resolve: entered } = gate()
  f.svc.focus = async () => {
    entered()
    await delay
    return focus()
  }
  // 降权时原连接会关闭，也可能先收到失败应答。两种情况都不能向中心发送消息。
  const pending = original.send('旧任务').then(
    (reply) => !reply.result,
    () => true
  )
  await checking
  const after = await f.act(policy(start.native.grantId, false))
  assert.equal(after.native.status, 'armed')
  assert.equal(after.native.fullAccess, false)
  f.svc.focus = focus
  release()
  assert.ok(await pending)
  await f.open(false)
  assert.deepEqual(
    f.received.filter((p) => p.kind === 'prompt').map((p) => p.text),
    ['测试']
  )
})

test('旧版侧栏请求不能查询模型、授权或向原生窗口注入消息', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  // 模拟来自旧版面板的未类型化输入，生产 Action 不再声明这些操作。
  const reject = async (payload: unknown) => {
    const before = f.work.snapshot()
    const after = await f.work.act(payload as Action)
    assert.match(after.error, /不支持此操作/)
    assert.ok(!Object.hasOwn(after.client, 'catalog'))
    assert.ok(!Object.hasOwn(after.chat, 'grantId'))
    assert.ok(!Object.hasOwn(after.chat, 'messages'))
    assert.deepEqual(after.native, before.native)
    assert.deepEqual(after.chat, before.chat)
  }
  const old = [
    { type: 'workModels', agent: 'pi' },
    { type: 'startChat', ...f.grant, fullAccess: true },
    { type: 'send', text: '旧版侧栏消息' }
  ]
  for (const payload of old) await reject(payload)
  assert.ok(!f.received.some((p) => ['nativeModels', 'start', 'prompt'].includes(String(p.kind))))
  await f.act({ type: 'armNative', ...f.grant })
  for (const payload of old) await reject(payload)
  const native = await f.window(false)
  for (const payload of old) await reject(payload)
  assert.ok((await native.send('原生窗口消息')).result)
  await f.until(() => f.received.some((p) => p.kind === 'prompt'))
  assert.deepEqual(
    f.received.filter((p) => p.kind === 'prompt').map((p) => p.text),
    ['原生窗口消息']
  )
  assert.equal(f.received.filter((p) => p.kind === 'start').length, 1)
  assert.equal(f.received.filter((p) => p.kind === 'nativeModels').length, 1)
  assert.ok(!Object.hasOwn(f.work.snapshot().chat, 'messages'))
})
