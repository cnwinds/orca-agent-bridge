import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { safeId } from '../src/core/center.ts'
import { CenterClient } from '../src/core/client.ts'
import type { Link } from '../src/core/transport.ts'
import { initialState, type DeviceUpdate } from '../src/protocol.ts'
import { UpdateClient } from '../src/update/channel.ts'
import { deviceUpdates } from '../src/update/device.ts'

const current = '0.18.3'
const target = '0.18.4'
const features = {
  kind: 'nativeFeatures',
  version: 1,
  deviceUpdates: 1,
  autoUpdate: true,
  release: target
}

function connect(t: TestContext, secondaryVersion?: string, primary = false) {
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
  const updates = primary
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

test('副配对只在中心声明支持时上报一次真实版本，中心无法要求更新', (t) => {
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

test('无版本或版本格式无效时不向副中心发送状态', (t) => {
  for (const version of [undefined, '', '0.18', '1.02.3', '1.2.3-test', '0.18.3\n']) {
    const { receive, sent } = connect(t, version)
    receive(features)
    assert.equal(sent.length, 0)
  }
})

test('有更新客户端时只上报主配对的真实更新状态', (t) => {
  const { receive, sent, state } = connect(t, current, true)
  receive(features)
  assert.equal(state.updates.mode, 'auto')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].kind, 'deviceStatus')
  assert.equal(sent[0].version, target)
  assert.equal(sent[0].managed, true)
  assert.equal(sent[0].enabled, true)
})
