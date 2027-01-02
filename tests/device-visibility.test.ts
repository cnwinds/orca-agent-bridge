import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { TextAgent } from '../src/agents/types.ts'
import { Controller } from '../src/core/controller.ts'
import { cleanCatalog } from '../src/core/models.ts'
import type { Overrides } from '../src/native/orca-commands.ts'
import type { Action, ExtraAgent } from '../src/protocol.ts'
import { openPi } from './pi-fixture.ts'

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
  '两台工作机先按设备授权，再入组共用模型，收紧时只结束失权会话并更新目录，连接和窗口保留',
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
        throw Error('模拟模型失败')
      }
    })
    const adapters = {
      pi: fixture('pi', ['team/hidden', 'team/a', 'team/b', 'team/c']),
      cursor: fixture('cursor', ['cursor-hidden', 'cursor-b'])
    }
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-visibility-')))
    const source = join(root, 'launcher')
    writeFileSync(source, 'fixture')
    const sockets: { destroy(): void }[] = []
    const directory = (name: string) => join(root, 'native-' + name)
    const machine = (name: string, path?: string) => {
      const secrets = new Map<string, string>()
      const commands: Overrides = { codex: '', antigravity: '', pi: '', cursor: '' }
      if (path) mkdirSync(path)
      const project = path ? { id: name, name, path } : null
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
          focus: async () => project,
          projects: async () => (project ? [project] : []),
          commandSettings: () => ({
            read: async () => ({ ...commands }),
            write: async (agent, value) => {
              commands[agent] = value
            }
          }),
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
      assert.equal(work.snapshot().native.status, 'idle')
      return pending.id
    }

    // 与原生启动器使用相同的回环 TLS 握手，直接检查 Chat 实际能读到的模型和会话。
    async function open(work: Controller, count: number) {
      const { name, workspace } = work.snapshot()
      await until(name + '同步模型', () => {
        const { client, native } = work.snapshot()
        return native.status === 'armed' && !client.configuring && native.providers?.length === count
      })
      const route = JSON.parse(readFileSync(join(directory(name), 'route.json'), 'utf8'))
      const chat = await openPi(route, undefined, workspace!.path)
      sockets.push(chat.socket)
      const models = async () => (await chat.models()).map((m) => m.name)
      return { ...chat, models }
    }
    // 公告后工作机异步读取目录，等它换成最新授权的模型。
    const listed = (work: Controller, name: string) =>
      until(work.snapshot().name + '更新目录', () => {
        const names = work.workModels().map((m) => m.displayName)
        return (
          !work.snapshot().client.configuring && names.length === 1 && names[0].endsWith(' · ' + name)
        )
      })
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
    const [first, second] = await Promise.all([open(a, 1), open(b, 2)])
    const bModels = ['🔗 测试中心 · c', '🔗 测试中心 · Cursor · cursor-b']
    assert.deepEqual(await first.models(), ['🔗 测试中心 · a', '🔗 测试中心 · b'])
    assert.deepEqual(await second.models(), bModels)
    const pick = { provider: 'team', modelId: 'a' }
    assert.equal((await second.rpc('set_model', pick)).success, false)
    await first.select('🔗 测试中心 · b')
    assert.equal((await first.prompt('测试')).stopReason, 'error')
    assert.equal((await second.prompt('测试')).stopReason, 'error')
    assert.equal(runs, 2)
    await until('两台工作机会话就绪', () =>
      [a, b].every((m) => m.snapshot().sessions[0]?.status === 'ready')
    )

    // 甲当前会话及缓存都包含将被撤销的模型。乙不应丢失现有会话或目录。
    assert.equal(a.snapshot().sessions[0].model, 'team/b')
    const before = b.snapshot()
    await perform(center, { type: 'setAccess', id: aId, agent: 'pi', models: ['team/a'] })
    await until('甲的失权会话结束', () => !a.snapshot().sessions.length)
    await listed(a, 'a')
    assert.equal(a.snapshot().client.status, 'online')
    assert.deepEqual(a.snapshot().client.agents, ['pi'])
    assert.equal(first.socket.destroyed, false)
    // 旧窗口仍列出原来的模型，发送时按最新授权拒绝。
    assert.equal((await first.prompt('越权')).stopReason, 'error')
    assert.equal(runs, 2)
    const renewed = await open(a, 1)
    assert.deepEqual(await renewed.models(), ['🔗 测试中心 · a'])
    assert.equal((await renewed.rpc('set_model', { provider: 'team', modelId: 'b' })).success, false)
    assert.equal(a.snapshot().sessions.length, 0)
    await renewed.prompt('测试')
    await until('甲以保留的模型重新建立会话', () => a.snapshot().sessions[0]?.status === 'ready')
    assert.equal(a.snapshot().sessions[0].model, 'team/a')
    assert.deepEqual(await second.models(), bModels)
    assert.deepEqual(b.snapshot().native, before.native)
    assert.deepEqual(b.snapshot().sessions, before.sessions)
    assert.deepEqual(b.snapshot().client, before.client)
    const devices = center.snapshot().host.devices
    assert.equal(devices.length, 2)
    assert.ok(devices.every((d) => d.online))
    assert.equal(runs, 3)

    // 直接沿用甲现有的模型。乙加入时失去 Cursor 和原 Pi 模型，原会话必须结束。
    const { host } = await perform(center, { type: 'createGroup', name: '工作室', deviceId: aId })
    const [group] = host.groups
    assert.deepEqual(group.access, { pi: ['team/a'] })
    assert.ok((await center.act({ type: 'setAccess', id: aId, agent: 'pi', models: '*' })).error)
    const invalid = await center.act({
      type: 'setGroupAccess',
      id: group.id,
      agent: 'pi',
      models: ['unknown']
    })
    assert.match(invalid.error, /模型列表/)
    const missing = await center.act({
      type: 'setGroupRelays',
      id: group.id,
      models: ['relay-' + 'a'.repeat(64)]
    })
    assert.match(missing.error, /上游授权/)
    await perform(center, { type: 'setDeviceGroup', id: bId, groupId: group.id })
    await until('乙原会话结束', () => !b.snapshot().sessions.length)
    await listed(b, 'a')
    const shared = await open(b, 1)
    assert.deepEqual(await shared.models(), ['🔗 测试中心 · a'])
    assert.equal(a.snapshot().sessions.length, 1, '甲的会话不受乙入组影响')
    await shared.prompt('测试')
    await until('乙以组内模型建立会话', () => b.snapshot().sessions[0]?.status === 'ready')
    await perform(center, { type: 'hostModels', agent: 'pi' })
    await perform(center, { type: 'setGroupAccess', id: group.id, agent: 'pi', models: ['team/b'] })
    await until('整组旧授权失效', () => [a, b].every((m) => !m.snapshot().sessions.length))
    await Promise.all([listed(a, 'b'), listed(b, 'b')])
    for (const chat of [first, second, renewed, shared]) assert.equal(chat.socket.destroyed, false)
    const both = await Promise.all([open(a, 1), open(b, 1)])
    for (const chat of both) {
      assert.deepEqual(await chat.models(), ['🔗 测试中心 · b'])
      assert.equal((await chat.rpc('set_model', pick)).success, false)
    }
  }
)
