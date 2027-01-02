import { test, type TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { connect, Hub, isPrivateAddress, type Link, type SecretStore } from '../src/core/transport.ts'

class Memory implements SecretStore {
  data = new Map<string, string>()
  async get(key: string) {
    return this.data.get(key) ?? null
  }
  async set(key: string, value: string) {
    this.data.set(key, value)
  }
  async delete(key: string) {
    this.data.delete(key)
  }
}

function unpack(text: string) {
  assert.ok(text.startsWith('DB1.'))
  return JSON.parse(Buffer.from(text.slice(4), 'base64url').toString())
}

function tamper(text: string, values: Record<string, unknown>) {
  return 'DB1.' + Buffer.from(JSON.stringify({ ...unpack(text), ...values })).toString('base64url')
}

async function setup(t: TestContext) {
  const center = new Memory()
  const client = new Memory()
  const links: Link[] = []
  const hub = new Hub(
    center,
    () => {},
    (link) => {
      links.push(link)
    }
  )
  const signal = AbortSignal.timeout(7000)
  await hub.start('127.0.0.1', 0, '我的中心')
  t.after(() => hub.stop())
  async function accept(invitation: string, device = client) {
    let checked = false
    const link = await connect(
      device,
      '我的电脑',
      invitation,
      (code, name) => {
        assert.equal(name, '我的中心')
        assert.match(code, /^\d{6}$/)
        const [pending] = hub.pending()
        assert.equal(pending.name, '我的电脑')
        assert.equal(pending.code, code)
        assert.equal(hub.currentInvite(), null)
        assert.equal(
          links.some((l) => l.id === pending.id),
          false
        )
        checked = true
        void hub.decide(pending.id, true)
      },
      signal
    )
    assert.ok(checked)
    return link
  }
  return { center, client, hub, links, accept, signal }
}

function closed(link: Link) {
  return new Promise<void>((resolve) => link.onClose(resolve))
}

const refusePair = () => assert.fail('未预期的确认请求')

test('无界面中心的帮助可独立显示，无需可用的 Codex、订阅或工作目录', () => {
  const entry = fileURLToPath(new URL('../scripts/headless.ts', import.meta.url))
  const output = execFileSync(process.execPath, ['--experimental-strip-types', entry, '--help'], {
    encoding: 'utf8',
    windowsHide: true,
    env: { PATH: '', SystemRoot: process.env.SystemRoot }
  })
  assert.match(output, /仅限本人/)
  assert.match(output, /非交互模式不接受新设备/)
  assert.doesNotMatch(output, /中心已启动/)
})

test('只接受回环、局域网及 Tailscale IPv4 地址', async () => {
  const hub = new Hub(
    new Memory(),
    () => {},
    () => {}
  )
  for (const addr of [
    '127.0.0.1',
    '10.0.0.2',
    '172.16.0.1',
    '172.31.0.1',
    '192.168.2.2',
    '100.64.0.1',
    '100.127.0.1'
  ]) {
    assert.ok(isPrivateAddress(addr))
  }
  for (const addr of [
    'localhost',
    '1.1.1.1',
    '127.1',
    '0.0.0.0',
    '172.32.0.1',
    '172.15.0.1',
    '100.128.0.1',
    '169.254.169.254',
    '::1',
    '::',
    '::ffff:127.0.0.1'
  ]) {
    assert.equal(isPrivateAddress(addr), false)
    await assert.rejects(hub.start(addr, 4444, '中心'), /私网/)
  }
  await assert.rejects(hub.start('127.0.0.1', 22, '中心'), /端口/)
  assert.throws(() => hub.invite(), /启动/)
})

test('双端确认后发送分片数据和连续小消息，结束后双方收到断开通知', { timeout: 10_000 }, async (t) => {
  const { hub, client, links, accept } = await setup(t)
  const invitation = hub.invite().invitation
  const user = await accept(invitation)
  const server = links[0]
  assert.equal(hub.devices()[0].online, true)
  assert.equal(server.name, '我的电脑')
  assert.equal(user.name, '我的中心')
  assert.equal(user.id, unpack(invitation).pin)
  assert.ok(!(await client.get('pair'))?.includes(unpack(invitation).token))
  const big = '行'.repeat(1450000)
  const results: unknown[] = []
  const received = new Promise<void>((resolve) =>
    user.onMessage((data) => {
      results.push(data)
      if (results.length === 3) resolve()
    })
  )
  server.onMessage((data) => server.send(data))
  user.send({ turn: 1 })
  user.send(big)
  user.send({ turn: 2 })
  await received
  assert.deepEqual(results, [{ turn: 1 }, big, { turn: 2 }])
  const down = closed(server)
  user.close()
  await down
  assert.equal(hub.devices()[0].online, false)
  assert.throws(() => server.send(1), /断开/)
})

test('更换、过期、篡改或已消费的邀请不能连接，拒绝申请不写入设备', { timeout: 10_000 }, async (t) => {
  const { hub, client, signal, links } = await setup(t)
  const obsolete = hub.invite().invitation
  const current = hub.invite().invitation
  for (const invalid of [
    'fake',
    obsolete,
    tamper(current, { expires: Date.now() - 1 }),
    tamper(current, { address: '0.0.0.0' }),
    tamper(current, { token: '0'.repeat(43) })
  ]) {
    await assert.rejects(connect(client, '我的电脑', invalid, refusePair, signal))
  }
  await assert.rejects(
    connect(client, '我的电脑', tamper(current, { pin: '0'.repeat(64) }), refusePair, signal),
    /证书指纹/
  )
  assert.ok(hub.currentInvite())
  await assert.rejects(
    connect(
      client,
      '我的电脑',
      current,
      () => {
        void hub.decide(hub.pending()[0].id, false)
      },
      signal
    ),
    /拒绝/
  )
  assert.equal(await client.get('pair'), null)
  assert.equal(hub.devices().length, 0)
  assert.equal(links.length, 0)
  await assert.rejects(connect(client, '我的电脑', current, refusePair, signal), /邀请/)
})

test('监听已关闭时保留拒绝连接码，不误报成设备授权或证书指纹问题', async (t) => {
  const { hub, client, signal } = await setup(t)
  const invitation = hub.invite().invitation
  await hub.stop()
  await assert.rejects(connect(client, '工作机', invitation, refusePair, signal), (e) => {
    assert.match(String(e), /ECONNREFUSED/)
    assert.doesNotMatch(String(e), /指纹|授权|失效|127\.0\.0\.1/)
    return true
  })
})

test(
  '连接存续中拒绝借旧的邀请复用，中心重启可以续连，撤销后立即踢出',
  { timeout: 10_000 },
  async (t) => {
    const { hub, client, center, signal, accept } = await setup(t)
    const invitation = hub.invite().invitation
    const first = await accept(invitation)
    const port = unpack(invitation).port
    await assert.rejects(connect(new Memory(), '另一台', invitation, refusePair, signal), /邀请/)
    await hub.stop()
    await closed(first)
    const restarted = new Hub(
      center,
      () => {},
      () => {}
    )
    t.after(() => restarted.stop())
    await restarted.start('127.0.0.1', port, '重启中心')
    const next = await connect(client, '我的电脑', null, refusePair, signal)
    assert.equal(next.id, first.id)
    assert.equal(next.name, '重启中心')
    const down = closed(next)
    await restarted.revoke(restarted.devices()[0].id)
    await down
    await assert.rejects(connect(client, '我的电脑', null, refusePair, signal), /拒绝/)
    await restarted.stop()
    await restarted.start('127.0.0.1', port, '重启中心')
    assert.deepEqual(restarted.devices(), [])
    await assert.rejects(connect(client, '我的电脑', null, refusePair, signal), /拒绝/)
  }
)

test('申请取消释放等待项，重新配对后超长帧触发断开', { timeout: 10_000 }, async (t) => {
  const { hub, client, accept, links } = await setup(t)
  const ctl = new AbortController()
  await assert.rejects(
    connect(client, '我的电脑', hub.invite().invitation, () => ctl.abort(), ctl.signal),
    /取消/
  )
  for (let i = 0; i < 100 && hub.pending().length; i++) await sleep(10)
  assert.equal(hub.pending().length, 0)
  const user = await accept(hub.invite().invitation)
  const down = closed(links[0])
  assert.throws(() => user.send('x'.repeat(8 * 1024 * 1024)), /过长/)
  await down
})

test('并发批准不会漏写授权，单台撤销不影响其他设备', { timeout: 10_000 }, async (t) => {
  const { hub, client, center, signal } = await setup(t)
  const other = new Memory()
  const invitation = hub.invite().invitation
  const first = connect(client, '家中电脑', invitation, () => {}, signal)
  for (let i = 0; i < 100 && hub.pending().length < 1; i++) await sleep(10)
  const second = connect(other, '公司电脑', hub.invite().invitation, () => {}, signal)
  for (let i = 0; i < 100 && hub.pending().length < 2; i++) await sleep(10)
  const entries = hub.pending()
  assert.equal(entries.length, 2)
  await Promise.all(entries.map((row) => hub.decide(row.id, true)))
  const [a, b] = await Promise.all([first, second])
  assert.equal(hub.devices().length, 2)
  const down = closed(a)
  await hub.revoke(entries[0].id)
  await down
  assert.deepEqual(hub.devices(), [{ id: entries[1].id, online: true, name: '公司电脑', access: {} }])
  b.close()
  await hub.stop()
  const newHub = new Hub(
    center,
    () => {},
    () => {}
  )
  t.after(() => newHub.stop())
  await newHub.start('127.0.0.1', unpack(invitation).port, '个人中心')
  await assert.rejects(connect(client, '家中电脑', null, refusePair, signal), /拒绝/)
  const restored = await connect(other, '公司电脑', null, refusePair, signal)
  assert.equal(restored.id, b.id)
  restored.close()
})

test('授权无法持久化就拒绝连接，存储损坏不回显原文', { timeout: 10_000 }, async (t) => {
  const { hub, client, center, signal, links } = await setup(t)
  center.set = async () => {
    throw new Error('测试存储不可用')
  }
  let decision: Promise<void> | undefined
  await assert.rejects(
    connect(
      client,
      '我的电脑',
      hub.invite().invitation,
      () => {
        decision = assert.rejects(hub.decide(hub.pending()[0].id, true), /测试存储不可用/)
      },
      signal
    ),
    /拒绝/
  )
  assert.ok(decision)
  await decision
  assert.deepEqual(hub.devices(), [])
  assert.equal(links.length, 0)
  assert.equal(await client.get('pair'), null)
  await client.set('pair', 'invalid-sensitive-test')
  await assert.rejects(
    connect(client, '我的电脑', null, refusePair, signal),
    /^Error: 设备存储数据损坏，请检查配对信息$/
  )
})

test('旧授权按当时的全局开关迁移一次，新设备配对不提供任何智能体', async (t) => {
  const { hub, center, accept } = await setup(t)
  await accept(hub.invite().invitation)
  const [entry] = hub.devices()
  assert.deepEqual(entry.access, {})
  assert.deepEqual(JSON.parse((await center.get('bridge-allowed'))!), [
    { id: entry.id, name: entry.name, access: {}, accessVersion: 1 }
  ])
  await hub.stop()
  const legacy = JSON.stringify([{ id: entry.id, name: entry.name }])
  await center.set('bridge-allowed', legacy)
  await hub.start('127.0.0.1', 0, '测试中心')
  assert.deepEqual(hub.devices()[0].access, { codex: '*' })
  await hub.stop()
  await hub.start('127.0.0.1', 0, '测试中心', true)
  assert.deepEqual(hub.devices()[0].access, { codex: '*' })
  await hub.stop()
  await center.set('bridge-allowed', legacy)
  await hub.start('127.0.0.1', 0, '测试中心', true)
  assert.deepEqual(hub.devices()[0].access, { codex: '*', antigravity: '*' })
  await hub.stop()
  await hub.start('127.0.0.1', 0, '测试中心', false)
  assert.deepEqual(hub.devices()[0].access, { codex: '*', antigravity: '*' })
  await hub.stop()
  await center.set(
    'bridge-allowed',
    JSON.stringify([{ ...entry, access: { pi: ['ok', ''], cursor: null, other: '*' } }])
  )
  await hub.start('127.0.0.1', 0, '测试中心', true)
  assert.deepEqual(hub.devices()[0].access, {})
})

test('0.8 关闭总开关时只移除未生效的授权，之后按设备单独调整、重启和续连', async (t) => {
  const { hub, center, client, accept, links, signal } = await setup(t)
  const other = new Memory()
  const invitation = hub.invite().invitation
  const port = unpack(invitation).port
  await accept(invitation)
  await accept(hub.invite().invitation, other)
  const [a, b] = hub.devices()
  await hub.stop()
  await center.set(
    'bridge-allowed',
    JSON.stringify([
      { id: a.id, name: a.name, access: { codex: ['one'], antigravity: '*', pi: ['local/m'] } },
      { id: b.id, name: b.name, access: { antigravity: ['hel'], cursor: '*' } }
    ])
  )
  await hub.start('127.0.0.1', port, '测试中心', false)
  const aAccess = { codex: ['one'], pi: ['local/m'] }
  const bAccess = { cursor: '*' }
  assert.deepEqual(
    hub.devices().map((d) => d.access),
    [aAccess, bAccess]
  )
  assert.deepEqual(JSON.parse((await center.get('bridge-allowed'))!), [
    { id: a.id, name: a.name, access: aAccess, accessVersion: 1 },
    { id: b.id, name: b.name, access: bAccess, accessVersion: 1 }
  ])
  await hub.stop()
  await hub.start('127.0.0.1', port, '测试中心', true)
  assert.deepEqual(
    hub.devices().map((d) => d.access),
    [aAccess, bAccess]
  )
  await hub.setAccess(a.id, 'antigravity', ['new'])
  const saved = await center.get('bridge-allowed')
  assert.deepEqual(JSON.parse(saved!), [
    { id: a.id, name: a.name, access: { ...aAccess, antigravity: ['new'] }, accessVersion: 1 },
    { id: b.id, name: b.name, access: bAccess, accessVersion: 1 }
  ])
  await hub.stop()
  await hub.start('127.0.0.1', port, '测试中心', false)
  const first = await connect(client, '电脑', null, refusePair, signal)
  const second = await connect(other, '电脑', null, refusePair, signal)
  assert.deepEqual(links[2].access, { ...aAccess, antigravity: ['new'] })
  assert.deepEqual(links[3].access, bAccess)
  assert.equal(await center.get('bridge-allowed'), saved)
  const end = closed(first)
  await hub.setAccess(a.id, 'antigravity', [])
  await end
  assert.equal(hub.devices()[1].online, true)
  assert.deepEqual(links[3].access, bAccess)
  second.close()
})

test('0.8 已开启总开关时保留设备原来的范围，新版缺少权限时不会回退到 0.7', async (t) => {
  const { hub, center } = await setup(t)
  await hub.stop()
  const records = [
    { id: 'a'.repeat(64), name: 'a', access: { antigravity: ['hel'] } },
    { id: 'b'.repeat(64), name: 'b', access: {} },
    { id: 'c'.repeat(64), name: 'c', access: { codex: '*' } },
    { id: 'd'.repeat(64), name: 'd', accessVersion: 1 },
    { id: 'e'.repeat(64), name: 'e', access: { antigravity: '*' } }
  ]
  await center.set('bridge-allowed', JSON.stringify(records))
  const expected = [{ antigravity: ['hel'] }, {}, { codex: '*' }, {}, { antigravity: '*' }]
  await hub.start('127.0.0.1', 0, '测试中心', true)
  assert.deepEqual(
    hub.devices().map((d) => d.access),
    expected
  )
  await hub.stop()
  await hub.start('127.0.0.1', 0, '测试中心', false)
  assert.deepEqual(
    hub.devices().map((d) => d.access),
    expected
  )
})

test('旧更新来源在重连后失效，保存设备时清除旧字段并保留分组和权限', async (t) => {
  const { center, client, hub, links, accept, signal } = await setup(t)
  const { invitation } = hub.invite()
  const port = unpack(invitation).port
  const first = await accept(invitation)
  const { id } = hub.devices()[0]
  await hub.setAccess(id, 'pi', ['demo'])
  const groupId = await hub.createGroup('开发', id)
  first.close()
  await hub.stop()
  const key = 'bridge-allowed'
  const saved = JSON.parse((await center.get(key))!)
  saved.devices[0].updateSource = 'original'
  await center.set(key, JSON.stringify(saved))
  await hub.start('127.0.0.1', port, '我的中心')
  const resumed = await connect(client, '我的电脑', null, refusePair, signal)
  const [device] = hub.devices()
  assert.equal(device.groupId, groupId)
  assert.deepEqual(device.access, { pi: ['demo'] })
  assert.equal('updateSource' in device, false)
  assert.equal('updateSource' in links.at(-1)!, false)
  await hub.renameDevice(id, '新备注')
  const next = JSON.parse((await center.get(key))!)
  assert.equal('updateSource' in next.devices[0], false)
  assert.equal(next.devices[0].groupId, groupId)
  assert.deepEqual(next.groups, saved.groups)
  resumed.close()
})

test('迁移写入失败或记录版本不兼容时不提供连接，也不覆盖原记录', async (t) => {
  const { hub, center } = await setup(t)
  await hub.stop()
  const key = 'bridge-allowed'
  const old = { id: 'a'.repeat(64), name: '设备', access: { antigravity: '*' } }
  const raw = JSON.stringify([old])
  await center.set(key, raw)
  const write = center.set.bind(center)
  center.set = async () => {
    throw Error('未写入')
  }
  await assert.rejects(hub.start('127.0.0.1', 0, '测试中心', false), /未写入/)
  assert.throws(() => hub.invite(), /启动/)
  assert.equal(await center.get(key), raw)
  center.set = write
  for (const rows of [[{ ...old, accessVersion: 2 }], [old, old]]) {
    const source = JSON.stringify(rows)
    await center.set(key, source)
    await assert.rejects(hub.start('127.0.0.1', 0, '测试中心', true), /重复或版本不兼容/)
    assert.equal(await center.get(key), source)
  }
})

test('同名设备分别保存，调整权限不断开连接，收紧时只通知对应设备核对会话，重连延续限制', async (t) => {
  const { hub, center, client, signal, accept, links } = await setup(t)
  const first = await accept(hub.invite().invitation)
  const other = await connect(
    new Memory(),
    '我的电脑',
    hub.invite().invitation,
    () => {
      void hub.decide(hub.pending()[0].id, true)
    },
    signal
  )
  const [a, b] = hub.devices()
  assert.notEqual(a.id, b.id)
  await Promise.all([
    hub.setAccess(a.id, 'pi', ['x/a', 'x/b']),
    hub.setAccess(a.id, 'codex', '*'),
    hub.setAccess(b.id, 'cursor', '*')
  ])
  assert.deepEqual(links[0].access, { pi: ['x/a', 'x/b'], codex: '*' })
  assert.deepEqual(links[1].access, { cursor: '*' })
  assert.ok(hub.devices().every((d) => d.online))
  await assert.rejects(hub.setAccess(a.id, 'pi', ['bridge-default']))
  await assert.rejects(hub.setAccess(a.id, 'pi', ['a', '']))
  await assert.rejects(hub.setAccess(a.id, 'other' as 'pi', '*'))
  const checks = [0, 0]
  links.forEach((link, i) => {
    link.restricted = () => checks[i]++
  })
  await hub.setAccess(a.id, 'pi', ['x/b'])
  assert.deepEqual(links[0].access, { pi: ['x/b'], codex: '*' })
  assert.deepEqual(checks, [1, 0])
  await hub.setAccess(a.id, 'cursor', '*')
  await hub.setAccess(a.id, 'cursor', [])
  assert.deepEqual(checks, [2, 0])
  assert.ok(hub.devices().every((d) => d.online))
  const end = closed(first)
  first.close()
  await end
  const after = await connect(client, '我的电脑', null, refusePair, signal)
  assert.deepEqual(links[2].access, { pi: ['x/b'], codex: '*' })
  center.set = async () => {
    throw Error('磁盘不可用')
  }
  await assert.rejects(hub.setAccess(a.id, 'pi', '*'))
  assert.deepEqual(links[2].access, { pi: ['x/b'], codex: '*' })
  other.close()
  after.close()
})
