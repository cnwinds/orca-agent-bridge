import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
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
    const machine = (name: string, path?: string) => {
      const secrets = new Map<string, string>()
      return new Controller(
        { binary: 'unused', adapters },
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
          notify: () => {}
        }
      )
    }
    const workspace = () => realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-visibility-')))
    const aPath = workspace(),
      bPath = workspace()
    const center = machine('测试中心'),
      a = machine('甲', aPath),
      b = machine('乙', bPath)
    t.after(async () => {
      await Promise.all([a.shutdown(), b.shutdown()])
      await center.shutdown()
      rmdirSync(aPath)
      rmdirSync(bPath)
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
      const denied = await work.act({ type: 'workModels', agent: 'pi' })
      assert.match(denied.error, /未授权/)
      assert.equal(denied.client.catalog, undefined)
      return pending.id
    }
    async function checkModels(work: Controller, agent: ExtraAgent, models: string[]) {
      const { client } = await perform(work, { type: 'workModels', agent })
      assert.deepEqual(client.catalog, { agent, models })
    }
    function start(work: Controller, model: string): Action {
      const { id: workspaceId, path: workspacePath } = work.snapshot().workspace!
      return { type: 'startChat', workspaceId, workspacePath, agent: 'pi', model }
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
    assert.match((await a.act({ type: 'workModels', agent: 'cursor' })).error, /未授权/)
    await checkModels(b, 'cursor', ['cursor-b'])
    await Promise.all([checkModels(a, 'pi', ['team/a', 'team/b']), checkModels(b, 'pi', ['team/c'])])
    assert.match((await b.act(start(b, 'team/a'))).error, /模型授权/)
    await Promise.all([perform(a, start(a, 'team/b')), perform(b, start(b, 'team/c'))])
    await until('两台工作机会话就绪', () => [a, b].every((m) => m.snapshot().chat.status === 'ready'))

    // 甲当前会话及缓存都包含将被撤销的模型。乙不应丢失现有会话或目录。
    assert.deepEqual(a.snapshot().client.catalog?.models, ['team/a', 'team/b'])
    assert.equal(a.snapshot().chat.model, 'team/b')
    const before = b.snapshot()
    await perform(center, { type: 'setAccess', id: aId, agent: 'pi', models: ['team/a'] })
    await until('甲断开连接', () => a.snapshot().client.status === 'offline')
    const offline = a.snapshot()
    assert.equal(offline.client.catalog, undefined)
    assert.equal(offline.client.agents, undefined)
    assert.equal(offline.chat.status, 'idle')
    await until('甲自动重连', () => a.snapshot().client.agents !== undefined)
    assert.equal(a.snapshot().client.status, 'online')
    assert.deepEqual(a.snapshot().client.agents, ['pi'])
    assert.equal(a.snapshot().client.catalog, undefined)
    await checkModels(a, 'pi', ['team/a'])
    assert.match((await a.act(start(a, 'team/b'))).error, /模型授权/)
    assert.equal(a.snapshot().chat.status, 'idle')
    await perform(a, start(a, 'team/a'))
    await until('甲以保留的模型重新建立会话', () => a.snapshot().chat.status === 'ready')
    assert.equal(a.snapshot().chat.model, 'team/a')
    assert.deepEqual(b.snapshot().chat, before.chat)
    assert.deepEqual(b.snapshot().client, before.client)
    const devices = center.snapshot().host.devices
    assert.equal(devices.length, 2)
    assert.ok(devices.every((d) => d.online))
    assert.equal(runs, 0)
  }
)
