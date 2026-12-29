import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { CenterClient } from '../src/core/client.ts'
import { Controller, type Services } from '../src/core/controller.ts'
import { safeId } from '../src/core/center.ts'
import type { Link } from '../src/core/transport.ts'
import { initialState, type Action, type DeviceUpdate } from '../src/protocol.ts'
import { UpdateClient } from '../src/update/channel.ts'
import { deviceUpdates } from '../src/update/device.ts'
import { memory } from './pi-fixture.ts'
import { fixture } from './release-fixture.ts'

const current = '0.18.3'
const target = '0.18.4'
const features = {
  kind: 'nativeFeatures',
  version: 1,
  deviceUpdates: 1,
  autoUpdate: true,
  release: target
}

function connect(t: TestContext, secondaryVersion?: string, managed = false) {
  const sent: Record<string, unknown>[] = []
  let receive!: (packet: unknown) => void
  const link: Link = {
    id: 'test',
    name: '测试中心',
    send: (p) => sent.push(p as Record<string, unknown>),
    onMessage: (callback) => {
      receive = callback
    },
    close() {},
    onClose() {}
  }
  const state = initialState()
  state.updates.current = target
  const updates = managed
    ? new UpdateClient(
        link,
        '',
        async () => assert.fail('不应安装'),
        state.updates,
        () => true,
        () => {}
      )
    : undefined
  const client = new CenterClient({ link, state, binary: '', changed() {}, updates, secondaryVersion })
  t.after(() => {
    client.dispose()
    updates?.close()
  })
  return { receive, sent, state, link }
}

test('没有安装器时只在中心声明支持后上报一次真实版本，中心无法要求更新', (t) => {
  const { receive, sent, state, link } = connect(t, current)
  const before = { ...state.updates }
  receive({ kind: 'nativeFeatures', version: 1 })
  receive({ ...features, deviceUpdates: '1' })
  receive({ ...features, version: 2 })
  assert.equal(sent.length, 0)
  receive(features)
  assert.equal(sent.length, 1)
  const report = sent[0]
  assert.ok(safeId(report.sid))
  assert.deepEqual(report, {
    kind: 'deviceStatus',
    sid: report.sid,
    version: current,
    enabled: false,
    managed: false,
    status: 'idle',
    percent: 0
  })

  const received: DeviceUpdate[] = []
  const center: Link = { ...link, updateStatus: (info) => received.push(info) }
  const receiver = deviceUpdates(center, target, () => assert.fail('不应授权更新'))
  receiver.report(report)
  assert.equal(received.length, 1)
  assert.equal(received[0].version, current)
  assert.equal(received[0].canUpdate, false)
  assert.ok(center.requestUpdate)
  assert.throws(() => center.requestUpdate!(current, target), /更新授权/)

  receive(features)
  receive({ ...features, policyOnly: true, autoUpdate: false })
  const sid = randomUUID()
  receive({ kind: 'requestUpdate', sid, current, target })
  receive({ kind: 'releasePart', sid, index: 0, offset: 0, size: 1, body: 'AA==' })
  assert.equal(sent.length, 1)
  assert.deepEqual(state.updates, before)
})

test('无版本或版本格式无效时不向中心发送只读状态', (t) => {
  for (const version of [undefined, '', '0.18', '1.02.3', '1.2.3-test', '0.18.3\n']) {
    const { receive, sent } = connect(t, version)
    receive(features)
    assert.equal(sent.length, 0)
  }
})

test('有更新客户端时只上报当前连接的真实更新状态', (t) => {
  const { receive, sent, state } = connect(t, current, true)
  receive(features)
  assert.equal(state.updates.mode, 'auto')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].kind, 'deviceStatus')
  assert.equal(sent[0].version, target)
  assert.equal(sent[0].managed, true)
  assert.equal(sent[0].enabled, true)
})

// ─── 真实中心回环：宿主未提供安装器时保留只读版本上报 ───────────────────

const readOnlyTarget = '0.19.0'
const readOnlyVersion = '0.18.6'

async function readOnlyFixture(t: TestContext) {
  const key = fixture()
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-readonly-')))
  const machines = new Set<Controller>()
  t.after(async () => {
    await Promise.all([...machines].map((m) => m.shutdown()))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const base = (): Services => ({
    secrets: memory(),
    getPrefs: async () => ({}),
    save: async () => {},
    focus: async () => null,
    projects: async () => [],
    notify: () => {}
  })
  async function act(controller: Controller, action: Action) {
    const state = await controller.act(action)
    assert.equal(state.error, '', action.type + ' ' + state.error)
    return state
  }
  async function bootCenter(folder: string, name: string) {
    const pluginDir = join(root, folder)
    mkdirSync(pluginDir, { recursive: true })
    for (const [file, content] of key.signed(readOnlyTarget)) {
      const path = join(pluginDir, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
    }
    const controller = new Controller({ binary: 'unused', pluginDir }, base())
    machines.add(controller)
    await controller.init('test-center')
    const probe = createServer()
    probe.listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const endpoint = probe.address()
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    assert.ok(endpoint && typeof endpoint === 'object')
    await act(controller, {
      type: 'startHost',
      address: '127.0.0.1',
      port: endpoint.port,
      name,
      autoStart: false
    })
    return controller
  }
  // 关键差异：工作机的 services 不提供 installUpdate，本机没有任何安装能力。
  const workData = new Map<string, string>()
  let workPrefs: Parameters<Services['save']>[0] | undefined
  const workServices: Services = {
    ...base(),
    secrets: {
      get: async (key) => workData.get(key) ?? null,
      set: async (key, value) => {
        workData.set(key, value)
      },
      delete: async (key) => {
        workData.delete(key)
      }
    },
    getPrefs: async () => workPrefs ?? {},
    save: async (prefs) => {
      workPrefs = prefs
    }
  }
  async function bootWork() {
    const pluginDir = join(root, 'work')
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(
      join(pluginDir, 'orca-plugin.json'),
      JSON.stringify({ id: 'device-bridge', version: readOnlyVersion })
    )
    const controller = new Controller({ binary: 'unused', pluginDir }, workServices)
    machines.add(controller)
    await controller.init('test')
    return { controller, pluginDir }
  }
  async function pair(work: Controller, center: Controller) {
    const { invitation } = (await act(center, { type: 'invite' })).host
    await act(work, { type: 'pair', invitation, name: '测试工作机' })
    await until('等待配对确认', () => work.snapshot().client.status === 'pending')
    const queue = center.snapshot().host.pending
    assert.equal(queue.length, 1, '中心未收到配对申请')
    const id = queue[0].id
    await act(center, { type: 'decide', id, accept: true })
    await untilDevice(center, id, (u) => !!u, '等待版本上报')
    return id
  }
  function deviceOf(center: Controller, id: string) {
    const device = center.snapshot().host.devices.find((d) => d.id === id)
    assert.ok(device, '中心设备清单缺少工作机')
    return device
  }
  async function until(label: string, poll: () => boolean, deadline = 15000) {
    for (let end = Date.now() + deadline; Date.now() < end;) {
      if (poll()) return
      await sleep(20)
    }
    assert.fail('等待超时 ' + label)
  }
  function untilDevice(
    center: Controller,
    id: string,
    ready: (u?: DeviceUpdate) => boolean,
    label = '等待版本上报'
  ) {
    return until(label, () => {
      const device = center.snapshot().host.devices.find((d) => d.id === id)
      return !!device && ready(device.update)
    })
  }
  return {
    bootCenter,
    bootWork,
    pair,
    deviceOf,
    act,
    untilDevice,
    remove: (m: Controller) => machines.delete(m)
  }
}

test(
  '没有安装器时每个配对中心都只读取版本且无法要求更新，重启后保持只读',
  { timeout: 90000 },
  async (t) => {
    const f = await readOnlyFixture(t)
    const a = await f.bootCenter('a', '只读中心甲')
    const b = await f.bootCenter('b', '只读中心乙')
    const work = await f.bootWork()
    assert.equal(work.controller.snapshot().updates.current, readOnlyVersion)
    const idA = await f.pair(work.controller, a)
    const idB = await f.pair(work.controller, b)
    assert.notEqual(idA, idB)
    const readOnly = (u?: DeviceUpdate) => u?.version === readOnlyVersion && u.phase === 'disabled'
    await f.untilDevice(a, idA, readOnly, '主中心未收到只读版本上报')
    await f.untilDevice(b, idB, readOnly, '副中心未收到只读版本上报')
    for (const [center, id] of [
      [a, idA],
      [b, idB]
    ] as const) {
      const report = f.deviceOf(center, id).update!
      assert.equal(report.version, readOnlyVersion)
      assert.equal(report.managed, false)
      assert.equal(report.phase, 'disabled')
      assert.equal(report.canUpdate, false)
      assert.equal(report.percent, 0)
      assert.equal(f.deviceOf(center, id).online, true)
    }
    const state = work.controller.snapshot()
    assert.equal(state.updates.offered, '')
    assert.equal(state.updates.status, 'idle')

    // 两个中心都无法要求更新，工作机也不产生任何下载。
    for (const [center, id] of [
      [a, idA],
      [b, idB]
    ] as const) {
      const refused = await center.act({
        type: 'updateDevice',
        id,
        current: readOnlyVersion,
        target: readOnlyTarget
      })
      assert.ok(refused.error, '只读工作机不能被要求更新')
    }
    await sleep(400)
    for (const [center, id] of [
      [a, idA],
      [b, idB]
    ] as const) {
      const report = f.deviceOf(center, id).update!
      assert.equal(report.version, readOnlyVersion)
      assert.equal(report.phase, 'disabled')
      assert.equal(report.canUpdate, false)
      assert.equal(report.percent, 0)
      assert.equal(f.deviceOf(center, id).online, true)
    }
    assert.equal(work.controller.snapshot().updates.status, 'idle')

    // 重启工作机后两个中心都恢复只读上报。
    f.remove(work.controller)
    await work.controller.shutdown()
    await f.untilDevice(a, idA, (u) => u?.phase === 'offline', '主中心未确认断开')
    await f.untilDevice(b, idB, (u) => u?.phase === 'offline', '副中心未确认断开')
    const next = await f.bootWork()
    await f.untilDevice(a, idA, readOnly, '重启后主中心未恢复只读上报')
    await f.untilDevice(b, idB, readOnly, '重启后副中心未恢复只读上报')
    assert.equal(f.deviceOf(a, idA).update!.managed, false)
    assert.equal(f.deviceOf(b, idB).update!.managed, false)
    assert.equal(next.controller.snapshot().updates.offered, '')
    const refused = await b.act({
      type: 'updateDevice',
      id: idB,
      current: readOnlyVersion,
      target: readOnlyTarget
    })
    assert.ok(refused.error)
  }
)
