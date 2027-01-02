import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  rmSync,
  existsSync,
  mkdirSync
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { Controller } from '../src/core/controller.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { defaultUsage, usagePeriods, type Action, type State } from '../src/protocol.ts'
import type { TextAgent } from '../src/agents/types.ts'
import type { Overrides } from '../src/native/orca-commands.ts'
import { memory, openPi } from './pi-fixture.ts'

const address = '127.0.0.1'
async function act(c: Controller, a: Action) {
  const state = await c.act(a)
  assert.equal(state.error, '', a.type + ' ' + state.error)
  return state
}
async function until(c: Controller, ready: (s: State) => boolean, label: string) {
  for (let i = 0; i < 500; i++) {
    const s = c.snapshot()
    if (ready(s)) return s
    await wait(12)
  }
  assert.fail(label + ' ' + c.snapshot().error)
}
async function host(c: Controller, name: string) {
  const socket = createServer().listen(0, address)
  await once(socket, 'listening')
  const at = socket.address()
  assert.ok(at && typeof at === 'object')
  await new Promise<void>((done) => socket.close(() => done()))
  await act(c, { type: 'startHost', name, address, port: at.port, autoStart: false })
  await act(c, { type: 'setUsage', settings: { ...defaultUsage(), mode: 'observe' } })
}
async function pair(center: Controller, client: Controller, name: string) {
  const { invitation } = (await act(center, { type: 'invite' })).host
  await act(client, { type: 'pair', invitation, name })
  const s = await until(client, (s) => s.client.status === 'pending', '等待配对')
  const [pending] = center.snapshot().host.pending
  assert.equal(pending.code, s.client.code)
  await act(center, { type: 'decide', id: pending.id, accept: true })
  await until(
    client,
    (s) => !!s.client.agents && !!s.client.usage && !s.client.configuring,
    '等待权限与用量'
  )
  return pending.id
}
async function sameUsage(center: Controller, client: Controller, device: string, tokens: number) {
  const s = await until(
    client,
    (s) => typeof s.client.usage === 'object' && s.client.usage.today.tokens === tokens,
    '等待用量'
  )
  const stats = center.snapshot().host.devices.find((d) => d.id === device)?.usage
  const view = s.client.usage
  assert.ok(stats && view && typeof view === 'object')
  for (const { value } of usagePeriods) assert.deepEqual(view[value], stats[value])
  assert.equal('limit' in view, false)
  assert.equal('groups' in view, false)
  return stats.today
}

test(
  '三端连接仅转发明确授权的模型，审批在末端执行，两级分别按设备计量，撤权立即终止',
  { timeout: 35000 },
  async (t) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'relay-test-')))
    const source = join(root, 'source')
    writeFileSync(source, 'fixture')
    const machine = (name: string, pi?: TextAgent) => {
      const path = join(root, name)
      mkdirSync(path)
      const w = { name, id: name, path }
      const commands: Overrides = { pi: '', codex: '', cursor: '', antigravity: '' }
      const directory = join(root, name + '-native')
      const c = new Controller(
        { binary: process.execPath, adapters: { pi } },
        {
          secrets: memory(),
          getPrefs: async () => ({ name }),
          save: async () => {},
          focus: async () => w,
          projects: async () => [w],
          notify: () => {},
          commandSettings: () => ({
            read: async () => ({ ...commands }),
            write: async (id, v) => {
              commands[id] = v
            }
          }),
          nativeInstall: {
            directory,
            source,
            digest: createHash('sha256').update('fixture').digest('hex')
          }
        }
      )
      return {
        c,
        path,
        open: () =>
          openPi(JSON.parse(readFileSync(join(directory, 'route.json'), 'utf8')), undefined, path)
      }
    }
    const model = 'test/glm-5.3-flash'
    let calls = 0
    const inputs: string[] = []
    const adapter: TextAgent = {
      id: 'pi',
      name: 'Pi',
      // 自定义 Pi 供应商也可以叫 relay，普通模型仍可直连和授权。
      models: async () => cleanCatalog({ data: [{ model }, { model: 'relay/second' }] }),
      async run(input) {
        inputs.push(input.model)
        input.usage?.({ total: 10, input: 8, cached: 2, output: 2 })
        ++calls
        if (calls % 2 === 1)
          return JSON.stringify({
            bridge: /"bridge":"([a-f0-9]{32})"/.exec(input.prompt)![1],
            tool: 'write_file',
            args: { path: 'check.txt', content: 'ok' + calls }
          })
        return '完成'
      }
    }
    const a = machine('上游', adapter),
      b = machine('中转站'),
      c = machine('末端')
    const all = [a, b, c]
    t.after(async () => {
      for (const { c } of [...all].reverse()) await c.shutdown()
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    })
    await Promise.all(all.map((m) => m.c.init('test')))
    await host(a.c, '上游')
    await host(b.c, '中转站')
    const bId = await pair(a.c, b.c, '中转站')
    const cId = await pair(b.c, c.c, '末端')
    await act(a.c, { type: 'setAccess', id: bId, agent: 'pi', models: '*' })
    await until(b.c, (s) => s.native.status === 'armed', '等待上游目录')
    assert.equal(b.c.snapshot().host.relayModels?.length ?? 0, 0)
    const bad = await b.c.act({ type: 'setRelays', id: cId, models: ['relay-' + 'a'.repeat(64)] })
    assert.match(bad.error, /上游授权/)
    await act(a.c, { type: 'setRelay', id: bId, enabled: true })
    const ready = await until(b.c, (s) => s.host.relayModels?.length === 2, '等待上游同意')
    const id = ready.host.relayModels!.find((row) => row.name.includes('glm'))!.id
    assert.deepEqual(c.c.snapshot().client.agents, [])
    await act(b.c, { type: 'renameCenter', id: ready.client.id!, alias: '保密备注' })
    await act(b.c, { type: 'setRelays', id: cId, models: [id] })
    await act(b.c, { type: 'setRelay', id: cId, enabled: true })
    const online = await until(
      c.c,
      (s) => s.native.status === 'armed' && !s.client.configuring && !!s.client.canRelay,
      '等待下游目录'
    )
    assert.equal(online.host.relayModels?.length ?? 0, 0, '中转模型不能再转发')
    assert.deepEqual(online.client.agents, ['pi'])
    const chat = await c.open()
    t.after(() => chat.socket.destroy())
    const list = await chat.models()
    assert.equal(list.length, 1)
    assert.match(list[0].name, /中转站 · 中转 .+ · test\/glm/)
    assert.ok(!JSON.stringify(list).includes('保密备注'))
    assert.equal((await chat.rpc('set_model', { provider: 'relay', modelId: 'second' })).success, false)
    const first = chat.prompt('写入合成文件')
    const approval = await until(c.c, (s) => !!s.sessions[0]?.approval, '等待末端审批')
    assert.equal(b.c.snapshot().sessions.length, 0)
    assert.equal(a.c.snapshot().sessions.length, 0)
    assert.equal(approval.sessions[0].fullAccess, false)
    assert.equal(approval.sessions[0].access, 'relay')
    const session = approval.sessions[0]
    assert.ok((await c.c.act({ type: 'setSessionAccess', id: session.id, fullAccess: true })).error)
    assert.ok(
      (await c.c.act({ type: 'approve', id: session.approval!.id, accept: true, scope: 'session' }))
        .error
    )
    assert.equal(c.c.snapshot().sessions[0].approval?.id, session.approval!.id)
    assert.equal(existsSync(join(c.path, 'check.txt')), false)
    await act(c.c, { type: 'approve', id: approval.sessions[0].approval!.id, accept: true })
    assert.equal((await first).content, '完成')
    assert.equal(readFileSync(join(c.path, 'check.txt'), 'utf8'), 'ok1')
    for (const m of [a, b]) assert.equal(existsSync(join(m.path, 'check.txt')), false)
    assert.deepEqual(inputs, [model, model])
    const downstream = await sameUsage(b.c, c.c, cId, 20)
    const upstream = await sameUsage(a.c, b.c, bId, 20)
    assert.deepEqual(downstream, upstream)
    assert.equal(upstream.turns, 1)
    await act(b.c, { type: 'setUsage', settings: { ...defaultUsage(), mode: 'fixed' } })
    await act(b.c, { type: 'setDeviceLimit', id: cId, limit: { weight: 2, daily: 1, paused: false } })
    assert.equal((await chat.prompt('应被限额拒绝')).stopReason, 'error')
    assert.equal(calls, 2)
    await act(b.c, { type: 'setUsage', settings: { ...defaultUsage(), mode: 'observe' } })
    assert.equal((await chat.rpc('prompt', { message: '撤权前请求' })).success, true)
    const second = await until(c.c, (s) => !!s.sessions[0]?.approval, '等待第二次审批')
    await act(a.c, { type: 'setRelay', id: bId, enabled: false })
    await until(
      c.c,
      (s) => !s.sessions.length && !s.client.agents?.length && !s.client.configuring,
      '撤权后移除目录'
    )
    assert.ok(
      (await c.c.act({ type: 'approve', id: second.sessions[0].approval!.id, accept: true })).error
    )
    assert.equal(readFileSync(join(c.path, 'check.txt'), 'utf8'), 'ok1')
    assert.equal(calls, 3)
  }
)
