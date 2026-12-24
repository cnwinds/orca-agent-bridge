import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { connect, type TLSSocket } from 'node:tls'
import type { TextAgent } from '../src/agents/types.ts'
import { Controller } from '../src/core/controller.ts'
import { cleanCatalog } from '../src/core/models.ts'
import type { Action, ExtraAgent } from '../src/protocol.ts'

const address = '127.0.0.1'

// 通过正式的 startHost 操作启动中心，使用系统分配的临时端口。
async function port() {
  const server = createServer()
  server.listen(0, address)
  await once(server, 'listening')
  const endpoint = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  assert.ok(endpoint && typeof endpoint === 'object')
  return endpoint.port
}

async function perform(controller: Controller, action: Action) {
  const state = await controller.act(action)
  assert.equal(state.error, '', action.type + ' ' + state.error)
  return state
}

async function until(label: string, ready: () => boolean) {
  const deadline = Date.now() + 8000
  while (!ready()) {
    if (Date.now() > deadline) assert.fail('等待超时 ' + label)
    await sleep(15)
  }
}

test(
  '两台工作机仅看到各自授权的智能体和模型，收紧权限仅使对应设备清缓存并自动重连',
  { timeout: 30000 },
  async (t) => {
    const lookups: string[] = []
    let runs = 0
    const fixture = (id: ExtraAgent, models: string[]): TextAgent => ({
      id,
      name: id,
      models: async () => {
        lookups.push(id)
        return cleanCatalog({ data: models.map((model) => ({ model })) })
      },
      run: async () => {
        runs++
        throw Error('目录测试不应发起模型请求')
      }
    })
    const adapters = {
      pi: fixture('pi', ['team/hidden', 'team/a', 'team/b', 'team/c']),
      cursor: fixture('cursor', ['cursor-hidden', 'cursor-b'])
    }
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-visibility-')))
    const source = join(root, 'launcher')
    writeFileSync(source, 'fixture')
    const sockets: TLSSocket[] = []
    const directory = (name: string) => join(root, 'native-' + name)
    const machine = (name: string, path?: string) => {
      const secrets = new Map<string, string>()
      if (path) mkdirSync(path)
      return new Controller(
        { binary: process.execPath, adapters },
        {
          secrets: {
            get: async (key) => secrets.get(key) ?? null,
            set: async (key, value) => {
              secrets.set(key, value)
            },
            delete: async (key) => {
              secrets.delete(key)
            }
          },
          getPrefs: async () => ({ name }),
          save: async () => {},
          focus: async () => (path ? { id: name, name, path } : null),
          nativeInstall: {
            directory: directory(name),
            source,
            digest: createHash('sha256').update('fixture').digest('hex')
          },
          notify: () => {}
        }
      )
    }
    const center = machine('测试中心'),
      a = machine('甲', join(root, 'a')),
      b = machine('乙', join(root, 'b'))
    t.after(async () => {
      for (const socket of sockets) socket.destroy()
      await Promise.all([a.shutdown(), b.shutdown()])
      await center.shutdown()
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    })
    await Promise.all([center, a, b].map((m) => m.init('test')))
    await perform(center, {
      type: 'startHost',
      address,
      port: await port(),
      name: '测试中心',
      autoStart: false
    })

    async function pair(work: Controller) {
      const name = work.snapshot().name
      const { invitation } = (await perform(center, { type: 'invite' })).host
      await perform(work, { type: 'pair', invitation, name })
      await until(name + '申请配对', () => work.snapshot().client.status === 'pending')
      const [pending] = center.snapshot().host.pending
      assert.equal(pending.name, name)
      assert.equal(pending.code, work.snapshot().client.code)
      await perform(center, { type: 'decide', id: pending.id, accept: true })
      await until(name + '收到权限', () => work.snapshot().client.agents !== undefined)
      assert.equal(work.snapshot().client.status, 'online')
      assert.deepEqual(work.snapshot().client.agents, [])
      await perform(work, { type: 'prepareNative' })
      const denied = await work.act(arm(work, ['pi']))
      assert.match(denied.error, /未授权/)
      assert.equal(denied.native.status, 'idle')
      return pending.id
    }
    function arm(work: Controller, providers: ExtraAgent[]): Action {
      const { client, workspace } = work.snapshot()
      assert.ok(workspace)
      return {
        type: 'armNative',
        host: client.host,
        workspaceId: workspace.id,
        workspacePath: workspace.path,
        providers,
        model: '',
        fullAccess: false
      }
    }

    // 与原生启动器使用相同的回环 TLS 握手，直接检查 Chat 实际能读到的模型和会话。
    async function open(work: Controller, providers: ExtraAgent[]) {
      const { name, workspace } = await perform(work, arm(work, providers))
      const route = join(directory(name), 'route.json')
      const { port, token, certificate } = JSON.parse(readFileSync(route, 'utf8'))
      const socket = connect({ host: address, port, ca: certificate, rejectUnauthorized: true })
      sockets.push(socket)
      await once(socket, 'secureConnect')
      const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
      socket.write(token + '\n')
      assert.equal((await lines.next()).value, 'OK')
      let id = 0
      async function call(method: string, params: object = {}) {
        socket.write(JSON.stringify({ id: ++id, method, params }) + '\n')
        for (;;) {
          const line = await lines.next()
          assert.ok(!line.done)
          const packet = JSON.parse(line.value)
          if (packet.id === id) return packet
        }
      }
      assert.ok((await call('initialize')).result)
      return {
        socket,
        models: async () =>
          (await call('model/list')).result.data.map((r: { model: string }) => r.model),
        start: (model: string) => call('thread/start', { cwd: workspace!.path, model })
      }
    }

    const aId = await pair(a),
      bId = await pair(b)
    assert.notEqual(aId, bId)
    assert.deepEqual(lookups, [])
    await perform(center, { type: 'hostModels', agent: 'pi' })
    await perform(center, { type: 'setAccess', id: aId, agent: 'pi', models: ['team/a', 'team/b'] })
    await perform(center, { type: 'setAccess', id: bId, agent: 'pi', models: ['team/c'] })
    await perform(center, { type: 'hostModels', agent: 'cursor' })
    await perform(center, { type: 'setAccess', id: bId, agent: 'cursor', models: ['cursor-b'] })
    await until(
      '两台工作机收到权限变更',
      () =>
        a.snapshot().client.agents?.includes('pi') === true &&
        b.snapshot().client.agents?.includes('cursor') === true
    )
    assert.deepEqual(a.snapshot().client.agents, ['pi'])
    assert.deepEqual(b.snapshot().client.agents, ['cursor', 'pi'])
    assert.match((await a.act(arm(a, ['cursor']))).error, /未授权/)
    const [first, second] = await Promise.all([open(a, ['pi']), open(b, ['pi', 'cursor'])])
    const bModels = ['bridge-pi/team/c', 'bridge-cursor/cursor-b']
    assert.deepEqual(await first.models(), ['bridge-pi/team/a', 'bridge-pi/team/b'])
    assert.deepEqual(await second.models(), bModels)
    assert.ok((await second.start('bridge-pi/team/a')).error)
    assert.ok((await first.start('bridge-pi/team/b')).result)
    assert.ok((await second.start('bridge-pi/team/c')).result)
    await until('两台工作机会话就绪', () => [a, b].every((m) => m.snapshot().chat.status === 'ready'))

    // 甲当前会话及缓存都包含将被撤销的模型。乙不应丢失现有会话或目录。
    assert.equal(a.snapshot().native.model, 'team/b')
    const before = b.snapshot()
    await perform(center, { type: 'setAccess', id: aId, agent: 'pi', models: ['team/a'] })
    await until('甲断开连接', () => a.snapshot().client.status === 'offline')
    const offline = a.snapshot()
    assert.equal(offline.native.status, 'idle')
    await until('原授权窗口断开', () => first.socket.destroyed)
    assert.equal(offline.client.agents, undefined)
    assert.equal(offline.chat.status, 'idle')
    await until('甲自动重连', () => a.snapshot().client.agents !== undefined)
    assert.equal(a.snapshot().client.status, 'online')
    assert.deepEqual(a.snapshot().client.agents, ['pi'])
    const renewed = await open(a, ['pi'])
    assert.deepEqual(await renewed.models(), ['bridge-pi/team/a'])
    assert.ok((await renewed.start('bridge-pi/team/b')).error)
    assert.equal(a.snapshot().chat.status, 'idle')
    assert.ok((await renewed.start('bridge-pi/team/a')).result)
    await until('甲以保留的模型重新建立会话', () => a.snapshot().chat.status === 'ready')
    assert.equal(a.snapshot().chat.model, 'team/a')
    assert.deepEqual(await second.models(), bModels)
    assert.deepEqual(b.snapshot().native, before.native)
    assert.deepEqual(b.snapshot().chat, before.chat)
    assert.deepEqual(b.snapshot().client, before.client)
    const devices = center.snapshot().host.devices
    assert.equal(devices.length, 2)
    assert.ok(devices.every((d) => d.online))
    assert.equal(runs, 0)
  }
)
