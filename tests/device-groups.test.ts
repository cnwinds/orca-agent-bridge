import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { connect, Hub, type Link, type SecretStore } from '../src/core/transport.ts'
import { memory } from './pi-fixture.ts'

const relay = (hex: string) => 'relay-' + hex.padEnd(64, '0')
const closed = (link: Link) => new Promise<void>((resolve) => link.onClose(resolve))
const refusePair = () => assert.fail('未预期的确认请求')
const key = 'bridge-allowed'

async function setup(t: TestContext) {
  const center = memory()
  const links: Link[] = []
  const hub = new Hub(
    center,
    () => {},
    (link) => links.push(link)
  )
  const signal = AbortSignal.timeout(30_000)
  await hub.start('127.0.0.1', 0, '我的中心')
  t.after(() => hub.stop())
  async function accept(device: SecretStore, label: string, groupId?: string) {
    const invitation = hub.invite().invitation
    return connect(
      device,
      label,
      invitation,
      (code) => {
        const [pending] = hub.pending()
        assert.equal(pending.code, code)
        assert.equal(pending.name, label)
        void hub.decide(pending.id, true, groupId)
      },
      signal
    )
  }
  return { center, hub, links, accept, signal }
}

test('空白组默认关闭，沿用工作机配置建组只带入模型', async (t) => {
  const { hub, links, accept } = await setup(t)
  assert.deepEqual(hub.groups(), [])
  const empty = await hub.createGroup('  书房  ')
  assert.deepEqual(hub.groups(), [{ id: empty, name: '书房', access: {} }])
  await hub.renameGroup(empty, '工作室')
  await accept(memory(), '甲', empty)
  await accept(memory(), '乙')
  const [a, b] = hub.devices()
  assert.equal(a.groupId, empty)
  assert.equal(b.groupId, undefined)
  for (const link of links) {
    assert.deepEqual(link.access, {})
    assert.deepEqual(link.relays, [])
  }
  await Promise.all([
    hub.setAccess(b.id, 'codex', '*'),
    hub.setRelays(b.id, [relay('b')]),
    hub.setRelay(b.id, true),
    hub.renameDevice(b.id, '乙备注')
  ])
  const group = await hub.createGroup('公司', b.id)
  const access = { codex: '*' }
  const relays = [relay('b')]
  assert.deepEqual(hub.groups(), [
    { id: empty, name: '工作室', access: {} },
    { id: group, name: '公司', access, relays }
  ])
  assert.deepEqual(hub.devices()[1], {
    ...b,
    alias: '乙备注',
    canRelay: true,
    groupId: group,
    access,
    relays
  })
  await accept(memory(), '丙', group)
  assert.deepEqual(links[2].access, access)
  assert.deepEqual(links[2].relays, relays)
  assert.equal(links[2].canRelay, false)
  assert.equal(hub.devices()[2].alias, undefined)
})

test(
  '分组放宽只公告组员，收紧直连与中转分别断开全部组员，组外不受影响',
  { timeout: 30_000 },
  async (t) => {
    const { hub, links, accept, signal } = await setup(t)
    const group = await hub.createGroup('研发组')
    const stores = [memory(), memory()]
    const first = [await accept(stores[0], '甲', group), await accept(stores[1], '乙', group)]
    await accept(memory(), '丙')
    const id = hub.devices()[2].id
    await hub.setAccess(id, 'codex', '*')
    await hub.setRelays(id, [relay('c')])
    const outsider = hub.devices()[2]
    const counts = [0, 0, 0]
    links.forEach((link, i) => {
      link.announce = () => counts[i]++
    })
    const r1 = relay('1'),
      r2 = relay('2')
    await Promise.all([
      hub.setGroupAccess(group, 'pi', ['a']),
      hub.setGroupAccess(group, 'pi', ['a', 'b']),
      hub.setGroupRelays(group, [r1]),
      hub.setGroupRelays(group, [r1, r2])
    ])
    assert.deepEqual(counts, [4, 4, 0])
    assert.ok(hub.devices().every((d) => d.online))
    for (const link of links.slice(0, 2)) {
      assert.deepEqual(link.access, { pi: ['a', 'b'] })
      assert.deepEqual(link.relays, [r1, r2])
    }
    await hub.setGroupAccess(group, 'pi', ['a'])
    await Promise.all(first.map(closed))
    assert.deepEqual(
      hub.devices().map((d) => d.online),
      [false, false, true]
    )
    assert.deepEqual(counts, [4, 4, 0])
    for (const link of links.slice(0, 2)) assert.equal(link.revoked, true)
    const second = await Promise.all(
      stores.map((store) => connect(store, '续连', null, refusePair, signal))
    )
    for (const link of links.slice(3)) {
      assert.deepEqual(link.access, { pi: ['a'] })
      assert.deepEqual(link.relays, [r1, r2])
    }
    await hub.setGroupRelays(group, [r2])
    await Promise.all(second.map(closed))
    for (const link of links.slice(3)) {
      assert.equal(link.revoked, true)
      assert.deepEqual(link.relays, [r2])
    }
    await hub.setGroupRelays(group, [])
    await hub.setGroupAccess(group, 'pi', [])
    for (const member of hub.devices().slice(0, 2)) {
      assert.deepEqual(member.access, {})
      assert.equal(member.relays, undefined)
      assert.equal(member.online, false)
    }
    assert.deepEqual(hub.devices()[2], outsider)
    assert.deepEqual(links[2].access, outsider.access)
    assert.deepEqual(links[2].relays, outsider.relays)
    assert.equal(counts[2], 0)
  }
)

test('改组立即切换模型，退出与解散保留当时的配置，单机修改不影响其他成员', async (t) => {
  const { hub, links, accept } = await setup(t)
  const groupA = await hub.createGroup('甲组')
  const groupB = await hub.createGroup('乙组')
  await hub.setGroupAccess(groupA, 'pi', ['a'])
  await hub.setGroupAccess(groupB, 'pi', ['a', 'b'])
  await hub.setGroupRelays(groupB, [relay('a')])
  await accept(memory(), '甲', groupA)
  await accept(memory(), '乙', groupB)
  await accept(memory(), '丙', groupB)
  const [a, b] = hub.devices()
  let announces = 0
  for (const link of links) link.announce = () => announces++
  await hub.setDeviceGroup(a.id, groupB)
  assert.equal(announces, 1)
  const joined = hub.devices()[0]
  assert.equal(joined.groupId, groupB)
  assert.deepEqual(links[0].access, b.access)
  assert.deepEqual(links[0].relays, b.relays)

  await hub.setDeviceGroup(a.id, null)
  assert.equal(announces, 1)
  await hub.setGroupAccess(groupB, 'codex', '*')
  assert.equal(announces, 3)
  const before = hub.devices()
  assert.equal(before[0].groupId, undefined)
  assert.deepEqual(before[0].access, b.access)
  assert.deepEqual(before[0].relays, b.relays)
  await hub.deleteGroup(groupB)
  assert.equal(announces, 3)
  assert.deepEqual(
    hub.groups().map((g) => g.id),
    [groupA]
  )
  assert.deepEqual(
    hub.devices(),
    before.map(({ groupId, ...device }) => device)
  )
  await hub.setAccess(b.id, 'cursor', '*')
  assert.equal(hub.devices()[2].access.cursor, undefined)
  assert.deepEqual(links[2].access, before[2].access)
  assert.ok(hub.devices().every((d) => d.online))
})

test('重启恢复分组与独立配置，备注与二次分享单独保存，撤销单台保留组授权', async (t) => {
  const { hub, center, accept, signal } = await setup(t)
  const group = await hub.createGroup('持久组')
  await hub.setGroupAccess(group, 'pi', ['p'])
  await hub.setGroupRelays(group, [relay('1')])
  const storeA = memory(),
    storeB = memory()
  await accept(storeA, '甲', group)
  await accept(storeB, '乙')
  const [a, b] = hub.devices()
  await hub.setAccess(b.id, 'codex', '*')
  await hub.setRelays(b.id, [relay('2')])
  await hub.renameDevice(a.id, '甲备注')
  await hub.setRelay(a.id, true)
  const groups = hub.groups()
  const { port } = JSON.parse((await storeA.get('pair'))!)
  await hub.stop()
  const links: Link[] = []
  const restarted = new Hub(
    center,
    () => {},
    (link) => links.push(link)
  )
  t.after(() => restarted.stop())
  await restarted.start('127.0.0.1', port, '重启中心')
  assert.deepEqual(restarted.groups(), groups)
  assert.deepEqual(restarted.devices(), hub.devices())
  await connect(storeA, '甲', null, refusePair, signal)
  await connect(storeB, '乙', null, refusePair, signal)
  for (const [i, d] of restarted.devices().entries()) {
    assert.equal(links[i].id, d.id)
    assert.equal(links[i].canRelay, !!d.canRelay)
    assert.equal('alias' in links[i], false)
    assert.deepEqual(links[i].access, d.access)
    assert.deepEqual(links[i].relays, d.relays)
  }
  await restarted.setGroupAccess(group, 'pi', ['p', 'q'])
  assert.deepEqual(links[0].access, { pi: ['p', 'q'] })
  assert.deepEqual(links[1].access, { codex: '*' })
  await restarted.revoke(a.id)
  assert.deepEqual(restarted.groups()[0].access, { pi: ['p', 'q'] })
  assert.deepEqual(
    restarted.devices().map((d) => d.id),
    [b.id]
  )
})

test('分组损坏不退回旧设备权限，解散最后一个组后仍能读取独立授权', async (t) => {
  const { hub, center, accept } = await setup(t)
  const group = await hub.createGroup('测试')
  await accept(memory(), '甲', group)
  await hub.setGroupAccess(group, 'pi', ['one'])
  await hub.stop()
  const saved = JSON.parse((await center.get(key))!)
  assert.deepEqual(saved.devices[0].access, {})
  saved.devices[0].access = { codex: '*' }
  for (const invalid of [
    { ...saved, version: 3 },
    { ...saved, groups: [] },
    { ...saved, groups: [...saved.groups, saved.groups[0]] },
    { ...saved, devices: [{ ...saved.devices[0], accessVersion: undefined }] }
  ]) {
    const raw = JSON.stringify(invalid)
    await center.set(key, raw)
    await assert.rejects(hub.start('127.0.0.1', 0, '测试中心'), /分组|版本/)
    assert.equal(await center.get(key), raw)
  }
  await center.set(key, JSON.stringify(saved))
  await hub.start('127.0.0.1', 0, '测试中心')
  assert.deepEqual(hub.devices()[0].access, { pi: ['one'] })
  await hub.deleteGroup(group)
  assert.ok(Array.isArray(JSON.parse((await center.get(key))!)))
  await hub.stop()
  await hub.start('127.0.0.1', 0, '测试中心')
  assert.deepEqual(hub.groups(), [])
  assert.equal(hub.devices()[0].groupId, undefined)
  assert.deepEqual(hub.devices()[0].access, { pi: ['one'] })
})

test('分组写入失败保持原状，恢复存储后可继续操作', { timeout: 30_000 }, async (t) => {
  const { hub, center, links, accept, signal } = await setup(t)
  const r1 = relay('1')
  const r2 = relay('2')
  const group = await hub.createGroup('原分组')
  await hub.setGroupAccess(group, 'pi', ['a'])
  await hub.setGroupRelays(group, [r1])
  const storeA = memory()
  const storeB = memory()
  await accept(storeA, '甲', group)
  await accept(storeB, '乙')
  const a = hub.devices().find((d) => d.name === '甲')!
  const b = hub.devices().find((d) => d.name === '乙')!
  await hub.setAccess(b.id, 'codex', '*')
  await hub.setRelays(b.id, [r2])

  const state = () => ({
    groups: hub.groups(),
    devices: hub.devices(),
    links: links.map((link) => ({
      id: link.id,
      access: structuredClone(link.access),
      relays: [...(link.relays ?? [])],
      canRelay: link.canRelay,
      revoked: link.revoked
    }))
  })
  const counts = [0, 0]
  links.forEach((link, i) => {
    link.announce = () => counts[i]++
  })
  const before = state()
  const stored = await center.get(key)
  const write = center.set.bind(center)
  center.set = async () => {
    throw new Error('测试存储不可用')
  }
  await assert.rejects(hub.createGroup('新分组'))
  await assert.rejects(hub.createGroup('新分组', b.id))
  await assert.rejects(hub.renameGroup(group, '改名'))
  await assert.rejects(hub.deleteGroup(group))
  await assert.rejects(hub.setDeviceGroup(a.id, null))
  await assert.rejects(hub.setDeviceGroup(b.id, group))
  await assert.rejects(hub.setGroupAccess(group, 'pi', ['a', 'b']))
  await assert.rejects(hub.setGroupRelays(group, [r1, r2]))
  await assert.rejects(hub.setGroupAccess(group, 'pi', []))
  await assert.rejects(hub.setGroupRelays(group, []))
  assert.deepEqual(state(), before)
  assert.deepEqual(await center.get(key), stored)
  assert.deepEqual(counts, [0, 0])
  assert.equal(
    hub.devices().every((d) => d.online),
    true
  )

  let decision: Promise<void> | undefined
  await assert.rejects(
    connect(
      memory(),
      '丙',
      hub.invite().invitation,
      () => {
        decision = assert.rejects(hub.decide(hub.pending()[0].id, true, group))
      },
      signal
    ),
    /拒绝/
  )
  assert.ok(decision)
  await decision
  assert.deepEqual(state(), before)
  assert.deepEqual(await center.get(key), stored)
  assert.deepEqual(counts, [0, 0])

  center.set = write
  await hub.renameGroup(group, '恢复分组')
  assert.equal(hub.groups()[0].name, '恢复分组')
  await hub.setGroupAccess(group, 'pi', ['a', 'b'])
  assert.deepEqual(counts, [1, 0])
  assert.deepEqual(links[0].access, { pi: ['a', 'b'] })
  assert.equal(
    hub.devices().every((d) => d.online),
    true
  )
})

test('拒绝无效分组名称、ID、授权和组员单机修改', { timeout: 30_000 }, async (t) => {
  const { hub, links, accept } = await setup(t)
  await accept(memory(), '甲')
  await accept(memory(), '乙')
  const [a, b] = hub.devices()
  const group = await hub.createGroup('正常组')
  await hub.setDeviceGroup(a.id, group)
  await hub.createGroup('Team')

  let announces = 0
  links[0].announce = () => announces++
  const snapshot = () => ({ groups: hub.groups(), devices: hub.devices() })
  const before = snapshot()

  const invalidNames: unknown[] = ['', '   ', 'a'.repeat(41), '组\n名', 'a\u0000b', 123]
  for (const name of invalidNames) {
    await assert.rejects(hub.createGroup(name as string))
    await assert.rejects(hub.renameGroup(group, name as string))
  }
  await assert.rejects(hub.createGroup('正常组'))
  await assert.rejects(hub.createGroup('team'))
  await assert.rejects(hub.renameGroup(group, 'team'))
  await assert.rejects(hub.createGroup('新组', 'f'.repeat(64)))
  await assert.rejects(hub.createGroup('新组', a.id))
  await assert.rejects(hub.renameGroup(randomUUID(), '其他'))
  await assert.rejects(hub.deleteGroup(randomUUID()))
  await assert.rejects(hub.setDeviceGroup('f'.repeat(64), group))
  await assert.rejects(hub.setDeviceGroup(b.id, randomUUID()))
  await assert.rejects(hub.setDeviceGroup(a.id, randomUUID()))

  for (const models of [null, undefined, {}, ['bridge-default'], ['ok', '']]) {
    await assert.rejects(hub.setGroupAccess(group, 'pi', models as never))
  }
  await assert.rejects(hub.setGroupAccess(group, 'unknown' as 'pi', '*'))
  await assert.rejects(hub.setGroupAccess(randomUUID(), 'pi', '*'))

  const validRelay = relay('1')
  const invalidRelays: unknown[] = [
    null,
    undefined,
    'relay-1',
    {},
    [validRelay, 'bad'],
    ['relay-' + 'A'.repeat(64)],
    ['relay-' + 'a'.repeat(63)],
    [123],
    Array.from({ length: 257 }, (_, i) => 'relay-' + i.toString(16).padStart(64, '0'))
  ]
  for (const models of invalidRelays) {
    await assert.rejects(hub.setGroupRelays(group, models as string[]))
  }
  await assert.rejects(hub.setGroupRelays(randomUUID(), [validRelay]))

  await assert.rejects(hub.setAccess(a.id, 'pi', '*'))
  await assert.rejects(hub.setRelays(a.id, [validRelay]))
  assert.deepEqual(snapshot(), before)
  assert.equal(announces, 0)
  assert.equal(
    hub.devices().every((d) => d.online),
    true
  )

  let failure: Promise<void> | undefined
  await assert.rejects(
    connect(
      memory(),
      '丙',
      hub.invite().invitation,
      () => {
        failure = assert.rejects(hub.decide(hub.pending()[0].id, true, randomUUID()))
      },
      AbortSignal.timeout(10_000)
    ),
    /拒绝/
  )
  assert.ok(failure)
  await failure
  assert.deepEqual(snapshot(), before)
})
