import assert from 'node:assert/strict'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import os from 'node:os'
import tls from 'node:tls'
import { test, type TestContext } from 'node:test'
import { Controller, type Services } from '../src/core/controller.ts'
import { listenAddresses, privateInterfaces } from '../src/core/platform.ts'
import { connect, Hub } from '../src/core/transport.ts'

const local = '127.0.0.1'
const lan = '192.168.55.12'
const vpn = '100.100.55.17'

function network(...ips: string[]) {
  return Object.fromEntries(
    ips.map((address, i) => [
      'nic' + i,
      [
        {
          family: 'IPv4' as const,
          address,
          internal: address === local,
          mac: '',
          netmask: '',
          cidr: null
        }
      ]
    ])
  )
}

function memory(): Services {
  const data = new Map<string, string>()
  let prefs: Awaited<ReturnType<Services['getPrefs']>> = {}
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
    getPrefs: async () => structuredClone(prefs),
    save: async (p) => {
      prefs = structuredClone(p)
    },
    projects: async () => [],
    focus: async () => null,
    notify() {}
  }
}

// 回环走真实 TLS。为测试虚拟网卡只模拟 listen/close，禁止触碰机器上的实际网卡。
function virtualNetwork(t: TestContext) {
  const ips = [local, lan, vpn]
  const bound = new Map<string, number>()
  const blocked = new Set<string>()
  const mock = t.mock.method(os, 'networkInterfaces', () => network(...ips))
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  const original = tls.Server.prototype.listen
  t.mock.method(
    tls.Server.prototype,
    'listen',
    function (this: tls.Server, opts: { host: string; port: number }, ready: () => void) {
      if (opts.host === local) return Reflect.apply(original, this, [opts, ready])
      const { host, port } = opts
      assert.ok([lan, vpn].includes(host))
      assert.ok(port > 0)
      let listening = false
      Object.defineProperty(this, 'listening', { get: () => listening })
      this.address = () => (listening ? { address: host, port, family: 'IPv4' } : null)
      this.close = (cb) => {
        if (listening) bound.delete(host)
        listening = false
        this.emit('close')
        cb?.()
        return this
      }
      queueMicrotask(() => {
        if (blocked.has(host) || bound.has(host)) return this.emit('error', Error('in use'))
        bound.set(host, port)
        listening = true
        ready()
      })
      return this
    }
  )
  return { ips, bound, blocked }
}

function unpack(invitation: string) {
  const { address, port } = JSON.parse(Buffer.from(invitation.slice(4), 'base64url').toString())
  return { address, port }
}

test('网卡带名称、私网去重、回环排末位，全部不放宽地址范围', () => {
  const rows = privateInterfaces(network(local, lan, lan, '8.8.8.8', vpn, '0.0.0.0', '169.254.1.1'))
  assert.deepEqual(rows, [
    { name: 'nic1', address: lan },
    { name: 'nic4', address: vpn },
    { name: 'nic0', address: local }
  ])
  const ips = rows.map((row) => row.address)
  assert.deepEqual(listenAddresses('all', ips), ips)
  assert.deepEqual(listenAddresses(lan, ips), [lan])
  for (const value of ['', '0.0.0.0', '10.10.10.10', '::', '8.8.8.8']) {
    assert.throws(() => listenAddresses(value, ips), /私网/)
  }
  assert.throws(() => listenAddresses('all', []), /私网/)
})

test('旧单网卡自动启动在地址消失时停用，不能擅自改成其他网卡或全部', async (t) => {
  const { ips, bound } = virtualNetwork(t)
  ips.splice(ips.indexOf(lan), 1)
  const services = memory()
  services.getPrefs = async () => ({ address: lan, autoStart: true, port: 47681 })
  const c = new Controller({ binary: process.execPath }, services)
  t.after(() => c.shutdown())
  await c.init('test')
  const s = c.snapshot()
  assert.equal(s.host.running, false)
  assert.deepEqual(s.host.listening, [])
  assert.match(s.error, /原监听地址/)
  assert.equal(bound.size, 0)
})

test('多网卡共用端口，绑定失败清理已开端口，切换保留已有邀请，移除地址使对应邀请失效', async (t) => {
  const { bound, blocked } = virtualNetwork(t)
  const hub = new Hub(
    memory().secrets,
    () => {},
    () => {}
  )
  t.after(() => hub.stop())
  blocked.add(vpn)
  await assert.rejects(hub.start([local, lan, vpn], 0, '测试中心'), /端口占用/)
  assert.equal(bound.size, 0)
  assert.deepEqual(hub.listening, [])
  await hub.start(local, 0, '测试中心')
  const previous = hub.invite()
  const { port } = unpack(previous.invitation)
  await assert.rejects(hub.listen([local, lan, vpn]), /端口占用/)
  assert.deepEqual(hub.listening, [local])
  assert.equal(bound.size, 0)
  blocked.clear()
  await assert.rejects(
    hub.listen([local, lan], async () => {
      throw Error('写入失败')
    }),
    /写入失败/
  )
  assert.equal(bound.size, 0)
  await hub.listen([local, lan, vpn, lan])
  assert.deepEqual([...bound.values()], [port, port])
  assert.equal(hub.listening.length, 3)
  assert.throws(() => hub.invite(), /指定/)
  for (const ip of ['all', '0.0.0.0', '10.2.3.4']) assert.throws(() => hub.invite(ip), /监听/)
  assert.ok(hub.currentInvite()?.invitation === previous.invitation)
  assert.deepEqual(unpack(hub.invite(vpn).invitation), { address: vpn, port })
  await hub.listen([local, lan])
  assert.equal(hub.currentInvite(), null)
  assert.deepEqual(unpack(hub.invite().invitation), { address: lan, port })
  await hub.stop()
  assert.equal(bound.size, 0)
})

test('增加网卡不影响配对和连接，核对号码中或在线的网卡不能被移除', async (t) => {
  virtualNetwork(t)
  const hub = new Hub(
    memory().secrets,
    () => {},
    () => {}
  )
  t.after(() => hub.stop())
  await hub.start(local, 0, '中心')
  const invitation = hub.invite().invitation
  const device = memory().secrets
  let ready!: () => void
  const pending = new Promise<void>((resolve) => {
    ready = resolve
  })
  const connection = connect(device, '测试工作机', invitation, ready, AbortSignal.timeout(10000))
  await Promise.race([pending, connection])
  await hub.listen([local, lan])
  await assert.rejects(hub.listen([lan]), /工作机连接/)
  await hub.decide(hub.pending()[0].id, true)
  const link = await connection
  t.after(() => link.close())
  await hub.listen([local, lan, vpn])
  await assert.rejects(hub.listen([vpn, lan]), /工作机连接/)
  assert.ok(hub.devices()[0].online)
  assert.ok(hub.listening.includes(local))
})

test(
  '中心改名保留邀请、配对和授权，保存失败不通知，在线和重连均使用新名称',
  { timeout: 15000 },
  async (t) => {
    const services = memory()
    const center = new Controller({ binary: process.execPath }, services)
    t.after(() => center.shutdown())
    await center.init('test')
    const probe = createServer().listen(0, local)
    await once(probe, 'listening')
    const addr = probe.address()
    assert.ok(addr && typeof addr !== 'string')
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    await center.act({
      type: 'startHost',
      address: local,
      port: addr.port,
      name: '原中心',
      autoStart: false
    })
    const invitation = (await center.act({ type: 'invite' })).host.invitation
    assert.ok(invitation)
    const save = services.save
    services.save = async () => {
      throw Error('存储失败')
    }
    const failed = await center.act({ type: 'setName', name: '未保存' })
    assert.match(failed.error, /存储失败/)
    assert.equal(failed.name, '原中心')
    assert.ok(failed.host.invitation === invitation)
    services.save = save
    let notify!: (name: string) => void
    const checked = new Promise<string>((resolve) => {
      notify = resolve
    })
    const work = memory().secrets
    const connection = connect(
      work,
      '测试工作机',
      invitation,
      (_, name) => notify(name),
      AbortSignal.timeout(10000)
    )
    assert.equal(await Promise.race([checked, connection.then(() => '提前配对')]), '原中心')
    const [pending] = center.snapshot().host.pending
    const renamed = await center.act({ type: 'setName', name: ' 新中心 ' })
    assert.equal(renamed.name, '新中心')
    assert.ok(renamed.host.pending[0]?.code === pending.code)
    const accepted = await center.act({
      type: 'decide',
      id: pending.id,
      code: pending.code,
      accept: true
    })
    assert.equal(accepted.error, '')
    const link = await connection
    t.after(() => link.close())
    assert.equal(link.name, '新中心')
    assert.equal((await services.getPrefs()).name, '新中心')
    const auth = await center.act({ type: 'setAccess', id: pending.id, agent: 'pi', models: '*' })
    assert.equal(auth.error, '')
    const notices: string[] = []
    const changed = new Promise<void>((resolve) => {
      link.onMessage((packet) => {
        const message = packet as { kind: string; name: string }
        if (message.kind === 'hostName') {
          notices.push(message.name)
          resolve()
        }
      })
    })
    for (const name of ['  ', '有\n换行', '甲'.repeat(41), '\u202e逆序']) {
      assert.ok((await center.act({ type: 'setName', name })).error)
    }
    services.save = async () => {
      throw Error('存储失败')
    }
    assert.ok((await center.act({ type: 'setName', name: '放弃' })).error)
    services.save = save
    const final = await center.act({ type: 'setName', name: '办公室' })
    assert.equal(final.error, '')
    assert.equal(final.host.port, addr.port)
    assert.equal(final.host.devices[0].online, true)
    await changed
    assert.deepEqual(notices, ['办公室'])
    link.close()
    const resumed = await connect(
      work,
      '测试工作机',
      null,
      () => assert.fail('已保存配对不需再次确认'),
      AbortSignal.timeout(10000)
    )
    t.after(() => resumed.close())
    assert.equal(resumed.name, '办公室')
    const [device] = center.snapshot().host.devices
    assert.equal(device.id, pending.id)
    assert.deepEqual(device.access, { pi: '*' })
    assert.equal((await services.getPrefs()).name, '办公室')
  }
)

test('控制器保存全部选择、刷新网卡、自动恢复，拒绝未知地址及存储失败回滚', async (t) => {
  const { ips, bound } = virtualNetwork(t)
  const probe = createServer().listen(0, local)
  await once(probe, 'listening')
  const addr = probe.address()
  assert.ok(addr && typeof addr !== 'string')
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  const services = memory()
  const create = () => new Controller({ binary: process.execPath }, services)
  let c = create()
  t.after(() => c.shutdown())
  await c.init('test')
  assert.ok((await c.act({ type: 'listenHost', address: 'all' })).error)
  const start = await c.act({
    type: 'startHost',
    address: local,
    port: addr.port,
    name: '中心',
    autoStart: true
  })
  assert.deepEqual(start.host.listening, [local])
  const save = services.save
  services.save = async () => {
    throw Error('存储失败')
  }
  const failed = await c.act({ type: 'listenHost', address: 'all' })
  assert.match(failed.error, /存储失败/)
  assert.deepEqual(failed.host.listening, [local])
  assert.equal(failed.host.address, local)
  services.save = save
  const changed = await c.act({ type: 'listenHost', address: 'all' })
  assert.equal(changed.error, '')
  assert.equal(changed.host.address, 'all')
  assert.deepEqual(changed.host.listening, [lan, vpn, local])
  assert.equal((await services.getPrefs()).address, 'all')
  const invite = await c.act({ type: 'invite', address: lan })
  assert.equal(invite.host.inviteAddress, lan)
  assert.equal(unpack(invite.host.invitation).address, lan)
  assert.ok((await c.act({ type: 'listenHost', address: '0.0.0.0' })).error)
  await c.shutdown()
  assert.equal(bound.size, 0)
  ips.pop()
  c = create()
  await c.init('test')
  assert.equal(c.snapshot().host.address, 'all')
  assert.deepEqual(c.snapshot().host.listening, [lan, local])
  ips.push(vpn)
  assert.deepEqual((await c.act({ type: 'refresh' })).host.listening, [lan, vpn, local])
  const stopped = await c.act({ type: 'stopHost' })
  assert.deepEqual(stopped.host.listening, [])
  assert.equal(bound.size, 0)
})
