import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { connect, type TLSSocket } from 'node:tls'
import type { TextAgent } from '../src/agents/types.ts'
import { Controller, type Services } from '../src/core/controller.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { Usage } from '../src/core/usage.ts'
import { defaultUsage, type Action, type State } from '../src/protocol.ts'

function services(): Services {
  const data = new Map<string, string>()
  return {
    secrets: {
      get: async (k) => data.get(k) ?? null,
      set: async (k, v) => {
        data.set(k, v)
      },
      delete: async (k) => {
        data.delete(k)
      }
    },
    getPrefs: async () => ({}),
    save: async () => {},
    focus: async () => null,
    notify: () => {}
  }
}

async function act(c: Controller, action: Action) {
  const s = await c.act(action)
  assert.equal(s.error, '', action.type + ' ' + s.error)
  return s
}

async function until(c: Controller, ready: (s: State) => boolean) {
  for (let i = 0; i < 500; i++) {
    const s = c.snapshot()
    assert.equal(s.error, '')
    if (ready(s)) return s
    await wait(10)
  }
  assert.fail('等待配对或权限同步超时')
}

test(
  '已连接的 Pi 原生会话开启仅统计后，GLM 的有报和缺报轮次均计入同一工作机',
  { timeout: 20000 },
  async (t) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-pi-usage-')))
    const cwd = join(root, 'project')
    const source = join(root, 'test.bin')
    const directory = join(root, 'native')
    const usageFile = join(root, 'usage', 'usage.sqlite')
    mkdirSync(cwd)
    writeFileSync(source, 'fixture')
    const model = 'example/glm-5.3-flash'
    let calls = 0
    const pi: TextAgent = {
      id: 'pi',
      name: 'Pi',
      models: async () => cleanCatalog({ data: [{ model }] }),
      async run(input) {
        assert.equal(input.model, model)
        if (++calls === 1) input.usage?.({ input: 13, output: 4, total: 17 })
        return '模拟回复'
      }
    }
    // 两端均使用真实控制器与回环 TLS，只替换模型、宿主和原生启动器。
    let notified: State | undefined
    const host = new Controller(
      { binary: process.execPath, adapters: { pi } },
      {
        ...services(),
        usageFile,
        notify(state) {
          notified = state
        }
      }
    )
    const work = new Controller(
      { binary: process.execPath },
      {
        ...services(),
        focus: async () => ({ id: 'project', name: '项目', path: cwd }),
        nativeInstall: {
          directory,
          source,
          digest: createHash('sha256').update('fixture').digest('hex')
        }
      }
    )
    let socket: TLSSocket | undefined
    t.after(async () => {
      socket?.destroy()
      await work.shutdown()
      await host.shutdown()
      rmSync(root, { force: true, recursive: true, maxRetries: 3 })
    })
    await Promise.all([host.init('test'), work.init('test')])
    const address = '127.0.0.1'
    const probe = createServer().listen(0, address)
    await once(probe, 'listening')
    const bound = probe.address()
    assert.ok(bound && typeof bound !== 'string')
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    await act(host, { type: 'startHost', address, port: bound.port, name: '中心', autoStart: false })
    const { invitation } = (await act(host, { type: 'invite' })).host
    await act(work, { type: 'pair', invitation, name: '工作机' })
    const pending = await until(work, (s) => s.client.status === 'pending')
    const { id, code } = host.snapshot().host.pending[0]
    assert.equal(pending.client.code, code)
    await act(host, { type: 'decide', id, accept: true })
    await act(host, { type: 'setAccess', id, agent: 'pi', models: '*' })
    await until(work, (s) => !!s.client.agents?.includes('pi'))
    await act(work, { type: 'prepareNative' })
    await act(work, {
      type: 'armNative',
      providers: ['pi'],
      workspaceId: 'project',
      workspacePath: cwd,
      host: '中心',
      model: '',
      fullAccess: false
    })
    const route = JSON.parse(readFileSync(join(directory, 'route.json'), 'utf8'))
    const peer = (socket = connect({
      host: address,
      port: route.port,
      ca: route.certificate,
      rejectUnauthorized: true
    }))
    await once(peer, 'secureConnect')
    const lines = createInterface({ input: peer })[Symbol.asyncIterator]()
    peer.write(route.token + '\n')
    assert.equal((await lines.next()).value, 'OK')
    let seq = 0
    async function receive() {
      const line = await lines.next()
      assert.ok(!line.done)
      return JSON.parse(line.value)
    }
    async function rpc(method: string, params: object = {}) {
      peer.write(JSON.stringify({ id: ++seq, method, params }) + '\n')
      for (;;) {
        const p = await receive()
        if (p.id !== seq) continue
        assert.ok(!p.error, p.error?.message)
        return p.result
      }
    }
    await rpc('initialize')
    const [row] = (await rpc('model/list')).data
    assert.equal(row.displayName, 'Pi · ' + model)
    const { thread } = await rpc('thread/start', { cwd, model: row.model })
    assert.equal(work.snapshot().native.agent, 'pi')
    assert.equal(host.snapshot().host.usage.settings.mode, 'off')
    await act(host, { type: 'setUsage', settings: { ...defaultUsage(), mode: 'observe' } })
    function today() {
      const { devices, usage } = host.snapshot().host
      assert.equal(usage.error, undefined)
      assert.equal(devices[0].id, id)
      return devices[0].usage!.today
    }
    assert.equal(today().turns, 0)
    for (let i = 1; i <= 2; i++) {
      const { turn } = await rpc('turn/start', {
        threadId: thread.id,
        model: row.model,
        input: [{ type: 'text', text: '第 ' + i + ' 轮' }]
      })
      for (;;) {
        const p = await receive()
        if (p.method !== 'turn/completed') continue
        assert.equal(p.params.turn.id, turn.id)
        assert.equal(p.params.turn.status, 'completed', p.params.turn.error?.message)
        break
      }
      assert.equal(calls, i)
      const expected = { turns: i, tokens: 17, reported: 1 }
      assert.deepEqual(today(), {
        ...expected,
        blocked: 0,
        models: [{ ...expected, agent: 'pi', model, effort: '' }]
      })
    }
    const device = host.snapshot().host.devices[0]
    const expected = device.usage
    // 面板通过推送刷新，不应等用户手动刷新或重新连接。
    await until(host, () => notified?.host.devices[0]?.usage?.today.turns === 2)
    assert.deepEqual(notified?.host.devices[0]?.usage, expected)
    await host.shutdown()
    const reopened = new Usage(usageFile)
    try {
      delete device.usage
      assert.equal(reopened.view([device]).settings.mode, 'observe')
      assert.deepEqual(device.usage, expected)
    } finally {
      reopened.close()
    }
  }
)
