import { strict as assert } from 'node:assert'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Device } from '../src/protocol.ts'
import { connect, Hub, invitationPin, type Link, type SecretStore } from '../src/core/transport.ts'

type InviteInfo = {
  address: string
  port: number
  pin: string
  token: string
  expires: number
}
type RelayDevice = Device & { alias?: string; canRelay?: boolean; relays?: string[] }
type SavedRecord = {
  id: string
  name: string
  access: unknown
  accessVersion: number
  alias?: string
  canRelay?: boolean
  relays?: string[]
}

class FileStore implements SecretStore {
  private readonly file: string
  constructor(dir: string, name: string) {
    this.file = join(dir, name)
  }
  private read(): Record<string, string> {
    if (!existsSync(this.file)) return {}
    return JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, string>
  }
  private write(data: Record<string, string>) {
    writeFileSync(this.file, JSON.stringify(data))
  }
  async get(key: string) {
    return this.read()[key] ?? null
  }
  async set(key: string, value: string) {
    const data = this.read()
    data[key] = value
    this.write(data)
  }
  async delete(key: string) {
    const data = this.read()
    delete data[key]
    this.write(data)
  }
}

function unpack(text: string): InviteInfo {
  assert.ok(text.startsWith('DB1.'))
  return JSON.parse(Buffer.from(text.slice(4), 'base64url').toString()) as InviteInfo
}

function tamper(text: string, values: Partial<InviteInfo>) {
  return 'DB1.' + Buffer.from(JSON.stringify({ ...unpack(text), ...values })).toString('base64url')
}

const relay = (hex: string) => 'relay-' + hex.padEnd(64, '0')

function closed(link: Link) {
  return new Promise<void>((resolve) => link.onClose(resolve))
}

const refusePair = () => assert.fail('未预期的确认请求')

const view = (hub: Hub): RelayDevice[] => hub.devices()

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-relay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

async function setup(t: TestContext) {
  const dir = tempDir(t)
  const center = new FileStore(dir, 'center.json')
  const links: Link[] = []
  const hub = new Hub(
    center,
    () => {},
    (link) => {
      links.push(link)
    }
  )
  const signal = AbortSignal.timeout(30_000)
  await hub.start('127.0.0.1', 0, '我的中心')
  t.after(() => hub.stop())
  const invitations: string[] = []
  let machineCount = 0
  function machine(name?: string) {
    machineCount++
    return new FileStore(dir, `${name ?? 'machine'}-${machineCount}.json`)
  }
  async function accept(device: SecretStore, label = '我的电脑') {
    const invitation = hub.invite().invitation
    invitations.push(invitation)
    let checked = false
    const link = await connect(
      device,
      label,
      invitation,
      (code, name) => {
        assert.equal(name, '我的中心')
        assert.match(code, /^\d{6}$/)
        const [pending] = hub.pending()
        assert.equal(pending.code, code)
        assert.equal(pending.name, label)
        checked = true
        void hub.decide(pending.id, true)
      },
      signal
    )
    assert.ok(checked)
    return link
  }
  return { dir, center, hub, links, accept, machine, invitations, signal }
}

async function saved(center: SecretStore): Promise<SavedRecord[]> {
  return JSON.parse((await center.get('bridge-allowed'))!) as SavedRecord[]
}

test('Hub.pin 和 invitationPin 返回当前证书指纹，停止后为 undefined', async (t) => {
  const dir = tempDir(t)
  const center = new FileStore(dir, 'center.json')
  const hub = new Hub(
    center,
    () => {},
    () => {}
  )
  t.after(() => hub.stop())
  assert.equal(hub.pin, undefined)
  await hub.start('127.0.0.1', 0, '测试中心')
  const invitation = hub.invite().invitation
  const info = unpack(invitation)
  assert.match(info.pin, /^[a-f0-9]{64}$/)
  assert.equal(hub.pin, info.pin)
  assert.equal(invitationPin(invitation), info.pin)
  assert.equal(invitationPin(`  ${invitation}\n`), info.pin)
  assert.throws(() => invitationPin('fake'), /邀请/)
  assert.throws(() => invitationPin(tamper(invitation, { expires: Date.now() - 1 })), /过期/)
  assert.throws(() => invitationPin(tamper(invitation, { pin: 'bad' })), /身份无效/)
  const port = info.port
  await hub.stop()
  assert.equal(hub.pin, undefined)
  const restarted = new Hub(
    center,
    () => {},
    () => {}
  )
  t.after(() => restarted.stop())
  await restarted.start('127.0.0.1', port, '测试中心')
  assert.equal(restarted.pin, info.pin)
  const nextInvite = restarted.invite().invitation
  assert.equal(invitationPin(nextInvite), info.pin)
})

test('新配对和旧授权记录默认关闭二次共享，重启后保持兼容', async (t) => {
  const { hub, center, machine, accept, links, invitations, signal } = await setup(t)
  const store = machine('a')
  const link = await accept(store)
  const [device] = view(hub)
  assert.equal(device.alias, undefined)
  assert.equal(device.canRelay, undefined)
  assert.equal(device.relays, undefined)
  assert.equal('alias' in device, false)
  assert.equal('canRelay' in device, false)
  assert.equal('relays' in device, false)
  assert.equal(link.canRelay, undefined)
  assert.equal(link.relays, undefined)
  assert.equal(links[0].canRelay, false)
  assert.deepEqual(links[0].relays, [])
  assert.deepEqual(await saved(center), [
    { id: device.id, name: '我的电脑', access: {}, accessVersion: 1 }
  ])

  const port = unpack(invitations[0]).port
  await hub.stop()
  await closed(link)
  await center.set(
    'bridge-allowed',
    JSON.stringify([{ id: device.id, name: '旧电脑', access: { pi: ['team/a'] }, accessVersion: 1 }])
  )
  const restartedLinks: Link[] = []
  const restarted = new Hub(
    center,
    () => {},
    (next) => {
      restartedLinks.push(next)
    }
  )
  t.after(() => restarted.stop())
  await restarted.start('127.0.0.1', port, '重启中心')
  const [restored] = view(restarted)
  assert.equal(restored.name, '旧电脑')
  assert.deepEqual(restored.access, { pi: ['team/a'] })
  assert.equal(restored.alias, undefined)
  assert.equal(restored.canRelay, undefined)
  assert.equal(restored.relays, undefined)
  const resumed = await connect(store, '我的电脑', null, refusePair, signal)
  const server = restartedLinks[0]
  assert.equal(server.id, device.id)
  assert.equal(server.canRelay, false)
  assert.deepEqual(server.relays, [])
  resumed.close()
})

test('备注和中转授权按设备持久化，重启后续连生效且不发送备注', async (t) => {
  const { hub, center, machine, accept, links, invitations, signal } = await setup(t)
  const aStore = machine('a')
  const bStore = machine('b')
  const workerA = await accept(aStore, '甲电脑')
  const workerB = await accept(bStore, '乙电脑')
  const [a, b] = view(hub)
  const serverA = links[0]
  const serverB = links[1]

  const messages: unknown[] = []
  workerA.onMessage((data) => messages.push(data))
  await hub.renameDevice(a.id, '  书房 Mac  ')
  assert.equal(view(hub).find((d) => d.id === a.id)!.alias, '书房 Mac')
  assert.equal(view(hub).find((d) => d.id === b.id)!.alias, undefined)
  assert.equal('alias' in serverA, false)
  await sleep(30)
  assert.deepEqual(messages, [])

  let announcesA = 0
  let announcesB = 0
  serverA.announce = () => announcesA++
  serverB.announce = () => announcesB++
  const relay1 = relay('a')
  const relay2 = relay('b')
  await Promise.all([hub.setRelay(a.id, true), hub.setRelays(a.id, [relay1, relay2, relay1])])
  assert.equal(serverA.canRelay, true)
  assert.deepEqual(serverA.relays, [relay1, relay2])
  assert.equal(announcesA, 2)
  assert.equal(serverB.canRelay, false)
  assert.deepEqual(serverB.relays, [])
  assert.equal(announcesB, 0)
  assert.equal(view(hub).find((d) => d.id === b.id)!.canRelay, undefined)
  assert.equal(view(hub).find((d) => d.id === b.id)!.relays, undefined)
  await sleep(30)
  assert.deepEqual(messages, [])

  const records = await saved(center)
  assert.deepEqual(
    records.find((d) => d.id === a.id),
    {
      id: a.id,
      name: '甲电脑',
      access: {},
      accessVersion: 1,
      alias: '书房 Mac',
      canRelay: true,
      relays: [relay1, relay2]
    }
  )
  assert.deepEqual(
    records.find((d) => d.id === b.id),
    { id: b.id, name: '乙电脑', access: {}, accessVersion: 1 }
  )

  const port = unpack(invitations[0]).port
  await hub.stop()
  await closed(workerA)
  await closed(workerB)
  const restartedLinks: Link[] = []
  const restarted = new Hub(
    center,
    () => {},
    (link) => {
      restartedLinks.push(link)
    }
  )
  t.after(() => restarted.stop())
  await restarted.start('127.0.0.1', port, '重启中心')
  const restored = view(restarted)
  const restoredA = restored.find((d) => d.id === a.id)!
  const restoredB = restored.find((d) => d.id === b.id)!
  assert.equal(restoredA.alias, '书房 Mac')
  assert.equal(restoredA.canRelay, true)
  assert.deepEqual(restoredA.relays, [relay1, relay2])
  assert.equal(restoredB.alias, undefined)
  assert.equal(restoredB.canRelay, undefined)
  assert.equal(restoredB.relays, undefined)

  const nextA = await connect(aStore, '甲电脑', null, refusePair, signal)
  const nextB = await connect(bStore, '乙电脑', null, refusePair, signal)
  const [serverA2, serverB2] = restartedLinks
  assert.equal(serverA2.id, a.id)
  assert.equal(serverA2.canRelay, true)
  assert.deepEqual(serverA2.relays, [relay1, relay2])
  assert.equal(serverB2.id, b.id)
  assert.equal(serverB2.canRelay, false)
  assert.deepEqual(serverB2.relays, [])

  // 撤销一台设备只移除它自己的备注和中转授权。
  await restarted.renameDevice(b.id, '临时备注')
  const downA = closed(nextA)
  await restarted.revoke(a.id)
  await downA
  const remaining = await saved(center)
  assert.deepEqual(remaining, [
    { id: b.id, name: '乙电脑', access: {}, accessVersion: 1, alias: '临时备注' }
  ])
  assert.deepEqual(
    view(restarted).map((d) => ({ id: d.id, alias: d.alias, canRelay: d.canRelay, relays: d.relays })),
    [{ id: b.id, alias: '临时备注', canRelay: undefined, relays: undefined }]
  )
  nextB.close()
})

test('收紧中转权限立即断开在线设备，放宽只刷新公告', async (t) => {
  const { hub, center, machine, accept, links, signal } = await setup(t)
  const store = machine('a')
  const worker = await accept(store)
  const [device] = view(hub)
  const server = links[0]
  let announces = 0
  server.announce = () => announces++

  await hub.setRelay(device.id, true)
  assert.equal(announces, 1)
  assert.equal(server.revoked, undefined)
  assert.equal(view(hub)[0].online, true)

  const relay1 = relay('1')
  const relay2 = relay('2')
  await hub.setRelays(device.id, [relay1])
  assert.equal(announces, 2)
  await hub.setRelays(device.id, [relay1, relay2])
  assert.equal(announces, 3)
  assert.deepEqual(server.relays, [relay1, relay2])
  assert.equal(view(hub)[0].online, true)

  const before = await center.get('bridge-allowed')
  await hub.setRelays(device.id, [relay2, relay1])
  assert.equal(announces, 3)
  assert.equal(await center.get('bridge-allowed'), before)
  assert.equal(view(hub)[0].online, true)

  const downWorker = closed(worker)
  const downServer = closed(server)
  await hub.setRelays(device.id, [relay2])
  await downWorker
  await downServer
  assert.equal(server.revoked, true)
  assert.deepEqual(server.relays, [relay2])
  assert.equal(view(hub)[0].online, false)
  assert.equal(announces, 3)
  assert.deepEqual(view(hub)[0].relays, [relay2])
  assert.deepEqual((await saved(center))[0].relays, [relay2])

  const worker2 = await connect(store, '我的电脑', null, refusePair, signal)
  const server2 = links[1]
  assert.equal(server2.canRelay, true)
  assert.deepEqual(server2.relays, [relay2])
  let announces2 = 0
  server2.announce = () => announces2++
  const downWorker2 = closed(worker2)
  const downServer2 = closed(server2)
  await hub.setRelay(device.id, false)
  await downWorker2
  await downServer2
  assert.equal(server2.canRelay, false)
  assert.equal(server2.revoked, true)
  assert.equal(announces2, 0)
  assert.equal(view(hub)[0].online, false)
  assert.equal(view(hub)[0].canRelay, undefined)
  assert.equal((await saved(center))[0].canRelay, undefined)

  const worker3 = await connect(store, '我的电脑', null, refusePair, signal)
  const server3 = links[2]
  assert.equal(server3.canRelay, false)
  assert.deepEqual(server3.relays, [relay2])
  worker3.close()
})

test('refreshRelays 只向有中转模型的在线设备重新发公告，公告失败时断开该设备', async (t) => {
  const { hub, machine, accept, links } = await setup(t)
  const workerA = await accept(machine('a'), '甲')
  const workerB = await accept(machine('b'), '乙')
  const workerC = await accept(machine('c'), '丙')
  const [a, b, c] = view(hub)
  await hub.setRelays(a.id, [relay('a')])
  await hub.setRelay(b.id, true)
  await hub.setRelays(c.id, [relay('c')])
  const downC = closed(links[2])
  workerC.close()
  await downC
  assert.equal(view(hub).find((d) => d.id === c.id)!.online, false)

  const calls = [0, 0]
  links[0].announce = () => calls[0]++
  links[1].announce = () => calls[1]++
  hub.refreshRelays()
  assert.deepEqual(calls, [1, 0])

  let closedA = false
  links[0].onClose(() => {
    closedA = true
  })
  links[0].announce = () => {
    throw new Error('模拟公告失败')
  }
  hub.refreshRelays()
  assert.equal(closedA, true)
  assert.equal(view(hub).find((d) => d.id === a.id)!.online, false)
  assert.equal(view(hub).find((d) => d.id === b.id)!.online, true)
  workerA.close()
  workerB.close()
})

test('拒绝非法备注和中转授权，不修改存储或在线连接', async (t) => {
  const { hub, center, machine, accept, links } = await setup(t)
  await accept(machine('a'))
  const [device] = view(hub)
  const server = links[0]
  let announces = 0
  server.announce = () => announces++

  const before = await center.get('bridge-allowed')
  const invalidAliases: unknown[] = [
    123,
    null,
    undefined,
    {},
    [],
    'a'.repeat(41),
    'a'.repeat(40) + '\n',
    'a\nb',
    'a\u0000b',
    'a\u007fb',
    'a\u202eb',
    'a\u2066b',
    'a'.repeat(40) + '\u0007'
  ]
  for (const alias of invalidAliases) {
    await assert.rejects(hub.renameDevice(device.id, alias as string), /设备备注/)
  }
  assert.equal(await center.get('bridge-allowed'), before)
  assert.equal(view(hub)[0].alias, undefined)
  assert.equal(announces, 0)
  assert.equal(view(hub)[0].online, true)

  await hub.renameDevice(device.id, '  ' + '备'.repeat(40) + '  ')
  assert.equal(view(hub)[0].alias, '备'.repeat(40))
  await hub.renameDevice(device.id, '   ')
  assert.equal(view(hub)[0].alias, undefined)
  assert.equal('alias' in view(hub)[0], false)
  const cleared = await center.get('bridge-allowed')
  await hub.renameDevice(device.id, '')
  assert.equal(await center.get('bridge-allowed'), cleared)

  for (const enabled of ['yes', 1, 0, null, undefined, {}]) {
    await assert.rejects(hub.setRelay(device.id, enabled as boolean), /二次共享设置无效/)
  }
  assert.equal(view(hub)[0].canRelay, undefined)
  assert.equal(announces, 0)

  const valid = relay('1')
  const invalidRelays: unknown[] = [
    null,
    undefined,
    'relay-1',
    {},
    [valid, 'bad'],
    ['relay-' + 'A'.repeat(64)],
    ['relay-' + 'a'.repeat(63)],
    ['relay-' + 'a'.repeat(65)],
    ['relay-' + 'g'.repeat(64)],
    ['other-' + 'a'.repeat(64)],
    [123],
    Array.from({ length: 257 }, (_, i) => 'relay-' + i.toString(16).padStart(64, '0'))
  ]
  const beforeRelays = await center.get('bridge-allowed')
  for (const models of invalidRelays) {
    await assert.rejects(hub.setRelays(device.id, models as string[]), /中转模型授权无效/)
  }
  assert.equal(await center.get('bridge-allowed'), beforeRelays)
  assert.equal(view(hub)[0].relays, undefined)
  assert.deepEqual(server.relays, [])
  assert.equal(announces, 0)

  const max = Array.from({ length: 256 }, (_, i) => 'relay-' + i.toString(16).padStart(64, '0'))
  await hub.setRelays(device.id, max)
  assert.equal(view(hub)[0].relays?.length, 256)
  assert.deepEqual(server.relays, max)
  assert.equal(announces, 1)

  const missing = 'f'.repeat(64)
  await assert.rejects(hub.renameDevice(missing, '备注'), /设备不存在/)
  await assert.rejects(hub.setRelay(missing, true), /设备不存在/)
  await assert.rejects(hub.setRelays(missing, [valid]), /设备不存在/)
  assert.equal(view(hub).length, 1)
  assert.equal(view(hub)[0].online, true)
})

test('持久化失败时备注和授权保持原值，不改变在线连接，恢复后可继续保存', async (t) => {
  const { hub, center, machine, accept, links } = await setup(t)
  const worker = await accept(machine('a'))
  const [device] = view(hub)
  const server = links[0]
  let announces = 0
  server.announce = () => announces++

  const relay1 = relay('1')
  const relay2 = relay('2')
  await hub.renameDevice(device.id, '原备注')
  await hub.setRelay(device.id, true)
  await hub.setRelays(device.id, [relay1])
  const original = await center.get('bridge-allowed')
  announces = 0

  const write = center.set.bind(center)
  center.set = async () => {
    throw new Error('测试存储不可用')
  }
  await assert.rejects(hub.renameDevice(device.id, '新备注'), /测试存储不可用/)
  await assert.rejects(hub.setRelay(device.id, false), /测试存储不可用/)
  await assert.rejects(hub.setRelays(device.id, [relay1, relay2]), /测试存储不可用/)
  assert.equal(view(hub)[0].alias, '原备注')
  assert.equal(view(hub)[0].canRelay, true)
  assert.deepEqual(view(hub)[0].relays, [relay1])
  assert.equal(server.canRelay, true)
  assert.deepEqual(server.relays, [relay1])
  assert.equal(announces, 0)
  assert.equal(view(hub)[0].online, true)
  assert.equal(await center.get('bridge-allowed'), original)

  center.set = write
  await hub.setRelays(device.id, [relay1, relay2])
  assert.deepEqual(view(hub)[0].relays, [relay1, relay2])
  assert.deepEqual(server.relays, [relay1, relay2])
  assert.equal(announces, 1)

  const down = closed(worker)
  await hub.setRelay(device.id, false)
  await down
  assert.equal(view(hub)[0].canRelay, undefined)
  assert.equal(server.revoked, true)
  const stored = (await saved(center))[0]
  assert.equal(stored.alias, '原备注')
  assert.equal(stored.canRelay, undefined)
  assert.deepEqual(stored.relays, [relay1, relay2])
})

test('启动时忽略损坏的备注和中转字段，保留有效授权', async (t) => {
  const { hub, center } = await setup(t)
  await hub.stop()
  const idA = 'a'.repeat(64)
  const idB = 'b'.repeat(64)
  const valid = relay('c')
  const many = Array.from({ length: 260 }, (_, i) => 'relay-' + i.toString(16).padStart(64, '0'))
  await center.set(
    'bridge-allowed',
    JSON.stringify([
      {
        id: idA,
        name: '旧设备',
        access: { pi: ['team/a'] },
        accessVersion: 1,
        alias: 'a'.repeat(41),
        canRelay: 'yes',
        relays: [valid, 'bad', 42]
      },
      {
        id: idB,
        name: '新设备',
        access: {},
        accessVersion: 1,
        alias: '  正常备注  ',
        canRelay: true,
        relays: many
      }
    ])
  )
  await hub.start('127.0.0.1', 0, '测试中心')
  const [a, b] = view(hub)
  assert.equal(a.alias, undefined)
  assert.equal(a.canRelay, undefined)
  assert.deepEqual(a.relays, [valid])
  assert.deepEqual(a.access, { pi: ['team/a'] })
  assert.equal(b.alias, '正常备注')
  assert.equal(b.canRelay, true)
  assert.equal(b.relays?.length, 256)
  assert.deepEqual(b.relays, many.slice(0, 256))
  await hub.stop()

  await center.set(
    'bridge-allowed',
    JSON.stringify([
      {
        id: idA,
        name: '旧设备',
        access: {},
        accessVersion: 1,
        alias: 'a\u0007b',
        canRelay: false,
        relays: 'bad'
      }
    ])
  )
  await hub.start('127.0.0.1', 0, '测试中心')
  const [broken] = view(hub)
  assert.equal(broken.alias, undefined)
  assert.equal(broken.canRelay, undefined)
  assert.equal(broken.relays, undefined)
})
