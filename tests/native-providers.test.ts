import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { connect, type TLSSocket } from 'node:tls'
import { restoreAutomation, type Rule } from '../src/core/automatic.ts'
import { Controller, type Services } from '../src/core/controller.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { Hub, type Link, type SecretStore } from '../src/core/transport.ts'
import { combineModels } from '../src/native/combined.ts'
import type { Action, Provider, State } from '../src/protocol.ts'

const catalog = cleanCatalog({
  data: ['same', 'next'].map((model) => ({
    model,
    supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '高' }]
  }))
})
const agents: Provider[] = ['pi', 'cursor']
type Frame = Record<string, unknown>
type Arm = Extract<Action, { type: 'armNative' }>

function memory(): SecretStore {
  const data = new Map<string, string>()
  return {
    get: async (k) => data.get(k) ?? null,
    set: async (k, v) => {
      data.set(k, v)
    },
    delete: async (k) => {
      data.delete(k)
    }
  }
}

// 只用隔离目录、内存命令和回环 TLS。中心仅响应目录、开始和合成轮次，不调用模型或执行工具。
async function fixture(t: TestContext, offered: Provider[]) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-providers-')))
  const first = { id: 'first', name: '工作区', path: join(root, 'first') }
  const second = { id: 'second', name: '工作区', path: join(root, 'second') }
  let focus = first
  mkdirSync(first.path)
  mkdirSync(second.path)
  const source = join(root, 'test.bin')
  const directory = join(root, 'native')
  writeFileSync(source, 'fixture')
  const route = () => JSON.parse(readFileSync(join(directory, 'route.json'), 'utf8'))
  const sockets: TLSSocket[] = []
  const probes: Provider[] = []
  const failing = new Set<Provider>()
  const starts: Frame[] = []
  const prompts: Frame[] = []
  let pending = 0
  let maxPending = 0
  let pause: ((send: () => void) => void) | undefined
  let current: Link
  const hub = new Hub(
    memory(),
    () => {},
    (link) => {
      current = link
      const features = setTimeout(
        () =>
          link.send({
            kind: 'nativeFeatures',
            version: 1,
            agents: offered,
            agy: offered.includes('antigravity')
          }),
        60
      )
      link.onClose(() => clearTimeout(features))
      link.onMessage((data) => {
        const p = data as Frame
        const sid = p.sid
        if (p.kind === 'nativeModels') {
          const agent = (p.agy ? 'antigravity' : (p.agent ?? 'codex')) as Provider
          probes.push(agent)
          maxPending = Math.max(maxPending, ++pending)
          const reply = () => {
            pending--
            link.send({
              kind: 'nativeModels',
              sid,
              ...(p.agy ? { agy: true, version: '1.6.3' } : { agent: p.agent }),
              ...(failing.has(agent) ? { error: '目录暂不可用' } : { catalog })
            })
          }
          if (pause) pause(reply)
          else setTimeout(reply, 12)
        }
        if (p.kind === 'start') {
          starts.push(p)
          link.send({ kind: 'event', sid, event: { type: 'ready', model: p.model, fullAccess: false } })
        }
        if (p.kind === 'prompt') {
          prompts.push(p)
          link.send({ kind: 'event', sid, event: { type: 'complete', text: '合成响应' } })
        }
      })
    }
  )
  let stored: Parameters<Services['save']>[0] | undefined
  const commands: import('../src/native/orca-commands.ts').Overrides = { codex: '', antigravity: '' }
  const work = new Controller(
    { binary: process.execPath, pluginDir: root },
    {
      secrets: memory(),
      getPrefs: async () => stored ?? {},
      save: async (prefs) => {
        stored = structuredClone(prefs)
      },
      focus: async () => focus,
      commandSettings: () => ({
        read: async () => ({ ...commands }),
        write: async (agent, value) => {
          commands[agent] = value
        }
      }),
      nativeInstall: { directory, source, digest: createHash('sha256').update('fixture').digest('hex') },
      notify: () => {}
    }
  )
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await work.shutdown()
    await hub.stop()
    rmSync(root, { force: true, recursive: true, maxRetries: 3 })
  })
  async function until(predicate: (s: State) => boolean) {
    for (let i = 0; i < 400; i++) {
      const s = work.snapshot()
      if (predicate(s)) return s
      await wait(20)
    }
    assert.fail(work.snapshot().error || '等待工作机状态变化超时')
  }
  async function act(action: Action) {
    const state = await work.act(action)
    assert.equal(state.error, '', action.type + ' ' + state.error)
    return state
  }
  await hub.start('127.0.0.1', 0, '中心')
  await work.init('test')
  await act({ type: 'pair', name: '工作机', invitation: hub.invite().invitation })
  await until((s) => s.client.status === 'pending')
  await hub.decide(hub.pending()[0].id, true)
  await until((s) => s.client.agents?.length === offered.length)
  const arm: Arm = {
    type: 'armNative',
    providers: [...offered],
    workspaceId: first.id,
    workspacePath: first.path,
    host: '中心',
    model: '',
    fullAccess: false
  }
  async function window() {
    const { port, token, certificate } = route()
    const socket = connect({ host: '127.0.0.1', port, ca: certificate, rejectUnauthorized: true })
    sockets.push(socket)
    await once(socket, 'secureConnect')
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
    socket.write(token + '\n')
    assert.equal((await lines.next()).value, 'OK')
    let id = 0
    async function rpc(method: string, params: object = {}) {
      socket.write(JSON.stringify({ id: ++id, method, params }) + '\n')
      for (;;) {
        const line = await lines.next()
        assert.ok(!line.done)
        const packet = JSON.parse(line.value)
        if (packet.id === id) return packet
      }
    }
    assert.ok((await rpc('initialize')).result)
    return rpc
  }
  return {
    act,
    arm,
    work,
    commands,
    route,
    probes,
    failing,
    starts,
    prompts,
    window,
    until,
    serial: () => assert.equal(maxPending, 1),
    remembered: () => stored?.automation?.rules[0]?.providers,
    otherProject: async () => {
      focus = second
      await work.workspaceChanged(second.id)
    },
    hold: () =>
      new Promise<() => void>((resolve) => {
        pause = (reply) => {
          pause = undefined
          resolve(reply)
        }
      }),
    reconnect: (next: Provider[]) => {
      offered = next
      current.close()
    }
  }
}

test(
  '仅获 Pi 和 Antigravity 时一键配置两个入口，目录逐个查询，部分失败不影响另一项',
  { timeout: 20000 },
  async (t) => {
    const f = await fixture(t, ['pi', 'antigravity'])
    await f.act({ type: 'configureCommands', target: 'both' })
    assert.match(f.commands.codex, / --orca-workspace$/)
    assert.match(f.commands.antigravity, / --orca-antigravity$/)
    for (const bad of [
      { providers: [] },
      { providers: ['pi', 'pi'] },
      { providers: ['pi', 'codex'] },
      { agent: 'pi' },
      { agy: true },
      { both: true },
      { model: 'same' }
    ] as Partial<Arm>[]) {
      const s = await f.work.act({ ...f.arm, ...bad })
      assert.ok(s.error)
      assert.equal(s.native.status, 'idle')
    }
    assert.deepEqual(f.probes, [])
    f.failing.add('pi')
    f.failing.add('antigravity')
    const failed = await f.work.act(f.arm)
    assert.ok(failed.error)
    assert.equal(failed.native.status, 'idle')
    f.failing.delete('pi')
    const onlyPi = await f.act({ ...f.arm, remember: 'project' })
    assert.deepEqual(f.remembered(), ['pi'])
    assert.deepEqual(onlyPi.native.providers, ['pi'])
    assert.equal(f.route().agyVersion, undefined)
    await f.act({ type: 'stopChat' })
    f.failing.add('pi')
    f.failing.delete('antigravity')
    const onlyAgy = await f.act(f.arm)
    assert.deepEqual(onlyAgy.native.providers, ['antigravity'])
    assert.equal(f.route().agyVersion, '1.6.3')
    assert.equal(f.route().both, false)
    await f.act({ type: 'stopChat' })
    f.failing.clear()
    f.probes.length = 0
    const both = await f.act(f.arm)
    assert.deepEqual(new Set(both.native.providers), new Set(f.arm.providers))
    assert.deepEqual(f.probes.slice().sort(), ['antigravity', 'pi'])
    assert.equal(f.route().both, true)
    f.serial()
  }
)

test(
  '原生同名模型按窗口选中来源，同线程可切模型但不能切智能体，重连不扩大已记住范围',
  { timeout: 25000 },
  async (t) => {
    const f = await fixture(t, agents)
    await f.act({ type: 'configureCommands', target: 'codex' })
    await f.act({ ...f.arm, remember: 'project' })
    assert.deepEqual(new Set(f.remembered()), new Set(agents))
    const m = combineModels([
      { provider: 'pi', catalog },
      { provider: 'cursor', catalog }
    ])
    const pi = m.alias('pi', 'same')
    const cursor = m.alias('cursor', 'same')
    const first = await f.window()
    const ids = (await first('model/list')).result.data.map((row: { model: string }) => row.model)
    assert.deepEqual(new Set(ids), new Set(m.catalog.data.map((r) => r.model)))
    assert.equal(f.starts.length, 0)
    const cwd = f.arm.workspacePath
    assert.ok((await first('thread/start', { cwd, model: 'same' })).error)
    const opened = (await first('thread/start', { cwd, model: pi })).result
    assert.equal(opened.model, pi)
    assert.equal(f.work.snapshot().native.agent, 'pi')
    const turn = { threadId: opened.thread.id, input: [{ type: 'text', text: '标记' }], effort: 'high' }
    const blocked = await first('turn/start', { ...turn, model: cursor })
    assert.match(blocked.error.message, /新建/)
    assert.ok((await first('turn/start', { ...turn, model: m.alias('pi', 'next') })).result)
    await f.until((s) => s.chat.status === 'ready')
    assert.deepEqual(
      f.prompts.map((p) => [p.model, p.effort]),
      [['next', 'high']]
    )
    const second = await f.window()
    assert.equal((await second('thread/start', { cwd, model: cursor })).result.model, cursor)
    assert.deepEqual(
      f.starts.map((p) => [p.agent, p.model]),
      [
        ['pi', 'same'],
        ['cursor', 'same']
      ]
    )
    assert.equal(f.work.snapshot().native.agent, 'cursor')
    f.probes.length = 0
    f.reconnect([...agents, 'codex'])
    await f.until((s) => s.client.status === 'offline')
    const resumed = await f.until((s) => s.native.status === 'armed')
    assert.deepEqual(new Set(resumed.native.providers), new Set(agents))
    assert.deepEqual(new Set(f.probes), new Set(agents))
    assert.equal(resumed.native.agent, undefined)
    f.probes.length = 0
    f.reconnect(['cursor', 'codex'])
    await f.until((s) => s.client.status === 'offline')
    const limited = await f.until((s) => s.native.status === 'armed')
    assert.deepEqual(limited.native.providers, ['cursor'])
    assert.deepEqual(f.probes, ['cursor'])
    const third = await f.window()
    assert.ok((await third('thread/start', { cwd, model: pi })).error)
    assert.equal(f.starts.length, 2)
    f.serial()
  }
)

test('损坏的合并服务偏好不能退回默认智能体授权，旧规则仍按原范围保留', () => {
  const base = { id: '', path: '', model: '', fullAccess: true }
  const legacy: Rule = { ...base, agent: 'pi', model: 'same' }
  const valid: Rule = { ...base, providers: ['pi', 'cursor'] }
  const malformed = [
    { providers: [] },
    { providers: ['pi', 'pi'] },
    { providers: ['pi', 'unknown'] },
    { providers: ['pi'], model: 'same' },
    { providers: ['pi'], agent: 'cursor' },
    { providers: ['pi'], agy: true },
    { providers: ['pi'], both: true }
  ].map((item) => ({ ...base, ...item })) as Rule[]
  const restored = restoreAutomation({
    pin: 'a'.repeat(64),
    updates: 'off',
    rules: [legacy, ...malformed, valid]
  })
  assert.deepEqual(restored.rules, [legacy, valid])
})

test('等待目录时切换项目，过期结果不能创建租约或保存自动授权', { timeout: 15000 }, async (t) => {
  const f = await fixture(t, agents)
  await f.act({ type: 'configureCommands', target: 'codex' })
  const pending = f.hold()
  const attempt = f.work.act({ ...f.arm, remember: 'project' })
  const resume = await pending
  await f.otherProject()
  resume()
  const s = await attempt
  assert.ok(s.error)
  assert.equal(s.native.status, 'idle')
  assert.equal(s.remembered.count, 0)
  assert.deepEqual(f.starts, [])
})
