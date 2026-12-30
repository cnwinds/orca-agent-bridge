import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { build } from 'esbuild'
import { Controller, type Services } from '../src/core/controller.ts'
import { connect, Hub, invitationPin, type Link } from '../src/core/transport.ts'
import type { Overrides } from '../src/native/orca-commands.ts'
import type { Action, DeviceUpdate, Provider, State } from '../src/protocol.ts'
import { releaseKey } from '../src/update/release.ts'
import { fixture as releaseFixture } from './release-fixture.ts'
import { memory, openPi, type Packet } from './pi-fixture.ts'

type ModelRow = { provider: string; id: string; name: string }
type Chat = Awaited<ReturnType<typeof openPi>>
type CenterInput = { name: string; models?: string[]; reply?: string; agents?: Provider[] }
type Center = {
  name: string
  hub: Hub
  received: Packet[]
  prompts: Packet[]
  link: () => Link
  connections: () => number
}

async function makeCenter(input: CenterInput): Promise<Center> {
  const models = input.models ?? ['team/same', 'team/next']
  const reply = input.reply ?? '合成响应'
  const agents = input.agents ?? ['pi']
  const received: Packet[] = []
  const prompts: Packet[] = []
  let link: Link | undefined
  let connections = 0
  const hub = new Hub(
    memory(),
    () => {},
    (peer) => {
      link = peer
      connections++
      const announce = () =>
        peer.send({
          kind: 'nativeFeatures',
          version: 1,
          sessions: 4,
          chat: 1,
          agents,
          agy: agents.includes('antigravity')
        })
      const timer = setTimeout(announce, 15)
      peer.onClose(() => clearTimeout(timer))
      peer.onMessage((data) => {
        const packet = data as Packet
        received.push(packet)
        const { kind, sid } = packet
        if (kind === 'nativeModels') {
          peer.send({
            kind,
            sid,
            ...(packet.agy ? { agy: true, version: '1.6.3' } : { agent: packet.agent }),
            catalog: { data: models.map((model) => ({ model })) }
          })
          return
        }
        if (kind === 'forget') {
          peer.send({ kind: 'forgotten', sid, done: true })
          return
        }
        const event = (value: Packet) => peer.send({ kind: 'event', sid, event: value })
        if (kind === 'start')
          event({ type: 'ready', model: packet.model, fullAccess: packet.fullAccess })
        if (kind === 'prompt') {
          prompts.push(packet)
          event({ type: 'complete', text: reply })
        }
      })
    }
  )
  await hub.start('127.0.0.1', 0, input.name)
  return {
    name: input.name,
    hub,
    received,
    prompts,
    link: () => {
      assert.ok(link, '中心尚未连接工作机')
      return link
    },
    connections: () => connections
  }
}

// 真实工作机 Controller 与回环 TLS，中心侧复用 Hub 配对和模拟目录/会话协议。
async function fixture(t: TestContext, inputs: CenterInput[], pluginVersion?: string) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-multi-')))
  if (pluginVersion)
    writeFileSync(
      join(root, 'orca-plugin.json'),
      JSON.stringify({ id: 'device-bridge', version: pluginVersion })
    )
  const project = (id: string) => {
    const path = join(root, id)
    mkdirSync(path)
    return { id, path, name: id }
  }
  const first = project('first')
  const second = project('second')
  const source = join(root, 'launcher')
  const directory = join(root, 'native')
  writeFileSync(source, 'fixture')
  const sockets: { destroy(): void }[] = []
  const original: Overrides = {
    codex: 'my-codex --custom',
    antigravity: '',
    pi: '',
    cursor: 'my-cursor'
  }
  const commands: Overrides = { ...original }
  const secrets = memory()
  let stored: Parameters<Services['save']>[0] | undefined
  let focus: State['workspace'] = first
  const listed = [first, second]
  const services: Services = {
    secrets,
    getPrefs: async () => structuredClone(stored ?? {}),
    save: async (prefs) => {
      stored = structuredClone(prefs)
    },
    focus: async () => focus,
    projects: async () => listed,
    notify: () => {},
    commandSettings: () => ({
      read: async () => ({ ...commands }),
      write: async (agent, value) => {
        commands[agent] = value
      }
    }),
    nativeInstall: {
      directory,
      source,
      digest: createHash('sha256').update('fixture').digest('hex')
    }
  }
  const create = () => new Controller({ binary: process.execPath, pluginDir: root }, services)
  let work = create()
  const centers: Center[] = []
  for (const input of inputs) centers.push(await makeCenter(input))
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await work.shutdown()
    await Promise.all(centers.map((c) => c.hub.stop()))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const state = () => work.snapshot()
  const centerOf = (s: State, id: string) => s.centers.find((c) => c.id === id)
  const route = () => JSON.parse(readFileSync(join(directory, 'route.json'), 'utf8'))
  async function until(ready: (s: State) => boolean, label = '等待超时') {
    for (let i = 0; i < 1000; i++) {
      const s = work.snapshot()
      if (ready(s)) return s
      await wait(10)
    }
    const s = work.snapshot()
    const view = {
      centers: s.centers?.map((c) => ({
        id: c.id,
        host: c.host,
        alias: c.alias,
        status: c.status,
        saved: c.saved,
        agents: c.agents
      })),
      client: {
        id: s.client.id,
        host: s.client.host,
        alias: s.client.alias,
        status: s.client.status,
        saved: s.client.saved
      },
      native: {
        status: s.native.status,
        providers: s.native.providers,
        fullAccess: s.native.fullAccess
      },
      error: s.error
    }
    assert.fail(label + ' ' + JSON.stringify(view))
  }
  async function act(action: Action) {
    const s = await work.act(action)
    assert.equal(s.error, '', action.type + ' ' + s.error)
    return s
  }
  const settled = (ids: string[] = []) =>
    until(
      (s) =>
        s.native.status === 'armed' &&
        !s.client.configuring &&
        s.centers.length > 0 &&
        s.centers.every((c) => !c.configuring) &&
        s.native.providers?.includes('pi') === true &&
        ids.every((id) => {
          const c = centerOf(s, id)
          return c?.status === 'online' && c.agents?.includes('pi') === true
        }),
      '等待中心目录同步超时'
    )
  async function pair(target: Center, name = '工作机') {
    const before = new Set(
      state()
        .centers.map((c) => c.id)
        .filter((id): id is string => !!id)
    )
    const invitation = target.hub.invite().invitation
    await act({ type: 'pair', invitation, name })
    let queue = target.hub.pending()
    for (let i = 0; i < 500 && !queue.length; i++) {
      await wait(10)
      queue = target.hub.pending()
    }
    assert.equal(queue.length, 1, '中心未收到配对申请')
    await until((s) => {
      const added = s.centers.find((c) => c.id && !before.has(c.id))
      return (
        !!added &&
        added.status === 'pending' &&
        added.code === queue[0].code &&
        added.host === target.name
      )
    }, '等待配对确认')
    await target.hub.decide(queue[0].id, true)
    const online = await until((s) => {
      const added = s.centers.find((c) => c.id && !before.has(c.id))
      return !!added && added.status === 'online'
    }, '等待新中心上线')
    const added = online.centers.find((c) => c.id && !before.has(c.id))
    assert.ok(added?.id, '新中心缺少编号')
    await settled([...before, added.id])
    return added.id
  }
  async function pi(cwd = first.path) {
    const chat = await openPi(route(), ['--mode', 'rpc'], cwd)
    sockets.push(chat.socket)
    return chat
  }
  async function chatWhen(ready: (models: ModelRow[]) => boolean, label = '等待新模型目录超时') {
    let last: ModelRow[] = []
    for (let i = 0; i < 250; i++) {
      const chat = await pi()
      try {
        const models = await chat.models()
        last = models
        if (ready(models)) return { chat, models }
      } catch {
        /* 目录更新期间新窗口可能暂时读不到模型。 */
      }
      chat.socket.destroy()
      await wait(20)
    }
    assert.fail(label + ' ' + JSON.stringify(last.map((m) => m.name)))
  }
  async function choose(chat: Chat, name: string) {
    const row = (await chat.models()).find((m) => m.name === name)
    assert.ok(row, '列表中没有 ' + name)
    const result = await chat.rpc('set_model', { provider: row.provider, modelId: row.id })
    assert.equal(result.success, true, result.error)
    return row
  }
  return {
    centers,
    first,
    second,
    services,
    commands,
    original,
    state,
    centerOf,
    until,
    act,
    settled,
    pair,
    pi,
    chatWhen,
    workModels: () => work.workModels(),
    choose,
    init: () => work.init('test'),
    setPrefs(next: Record<string, unknown>) {
      stored = next as unknown as Parameters<Services['save']>[0]
    },
    async restart() {
      await work.shutdown()
      work = create()
      await work.init('test')
    }
  }
}

// 用旧版单中心格式写入 primary 配对凭据，并让模拟中心批准这台工作机。
async function seedLegacyPair(target: Center) {
  const invitation = target.hub.invite().invitation
  const pin = invitationPin(invitation)
  const store = memory()
  const abort = new AbortController()
  const connecting = connect(store, '工作机', invitation, () => {}, abort.signal)
  let queue = target.hub.pending()
  for (let i = 0; i < 500 && !queue.length; i++) {
    await wait(10)
    queue = target.hub.pending()
  }
  assert.equal(queue.length, 1, '旧配对未收到确认请求')
  await target.hub.decide(queue[0].id, true)
  const link = await connecting
  link.close()
  const pair = await store.get('pair')
  assert.ok(pair, '旧配对未写入 primary 存储项')
  return { pair, pin }
}

test(
  '旧 primary 配对与两个同名中心共存，同名模型按中心路由且单中心也显示前缀',
  { timeout: 40000 },
  async (t) => {
    const f = await fixture(t, [
      { name: '中心', models: ['team/same', 'team/next'], reply: '甲回复' },
      { name: '中心', models: ['team/same', 'team/next'], reply: '乙回复' }
    ])
    const [a, b] = f.centers
    const legacy = await seedLegacyPair(a)
    await f.services.secrets.set('pair', legacy.pair)
    f.setPrefs({
      name: '工作机',
      host: a.name,
      auto: true,
      address: '127.0.0.1',
      port: 47681,
      autoStart: false,
      trust: { pin: legacy.pin, projects: [] }
    })
    await f.init()
    await f.until(
      (s) =>
        s.centers.length === 1 &&
        s.centers[0].id === 'primary' &&
        s.centers[0].host === '中心' &&
        s.centers[0].status === 'online' &&
        s.centers[0].agents?.includes('pi') === true,
      '旧 primary 配对未恢复'
    )
    await f.settled(['primary'])

    // 只有一个中心时也带中心前缀。
    const one = await f.pi()
    assert.deepEqual(
      (await one.models()).map((m) => m.name),
      ['🔗 中心 · same', '🔗 中心 · next']
    )
    assert.equal((await one.prompt('单中心问')).content, '甲回复')
    assert.deepEqual(
      a.prompts.map((p) => p.text),
      ['单中心问']
    )
    assert.equal(b.prompts.length, 0)

    const secondId = await f.pair(b)
    assert.notEqual(secondId, 'primary')
    await f.until(
      (s) =>
        s.centers.length === 2 &&
        s.centers.some((c) => c.id === 'primary' && c.status === 'online') &&
        s.centers.some((c) => c.id === secondId && c.host === '中心' && c.status === 'online'),
      '两个同名中心未同时在线'
    )
    assert.ok((await f.services.secrets.get('pair')) === legacy.pair, '旧 primary 配对不能被覆盖')

    // 新建窗口能看到两个同名中心的模型，旧窗口仍保留单中心目录。
    const { chat: two, models } = await f.chatWhen((list) => list.length === 4)
    const cliModels = f.workModels()
    assert.deepEqual(
      cliModels.map((m) => m.model).sort(),
      models.map((m) => m.provider + '/' + m.id).sort()
    )
    assert.deepEqual(new Set(cliModels.map((m) => m.centerId)), new Set(['primary', secondId]))
    assert.deepEqual(models.map((m) => m.name).sort(), [
      '🔗 中心 (1) · next',
      '🔗 中心 (1) · same',
      '🔗 中心 (2) · next',
      '🔗 中心 (2) · same'
    ])
    assert.ok(models.every((m) => /^🔗 中心(?: \(\d+\))? · /.test(m.name)))
    const same = models.filter((m) => m.name.endsWith(' · same'))
    assert.equal(same.length, 2)
    assert.equal(new Set(same.map((m) => m.provider + '/' + m.id)).size, 2, '同名模型必须使用不同标识')
    assert.deepEqual(
      (await one.models()).map((m) => m.name),
      ['🔗 中心 · same', '🔗 中心 · next']
    )

    // 两个同名模型分别路由到各自中心，回答也来自对应中心。
    const asked: { text: string; content: string }[] = []
    for (const [i, row] of same.entries()) {
      const result = await two.rpc('set_model', { provider: row.provider, modelId: row.id })
      assert.equal(result.success, true, result.error)
      const text = '同名问' + (i + 1)
      asked.push({ text, content: (await two.prompt(text)).content })
    }
    const aTexts = a.prompts.map((p) => p.text)
    const bTexts = b.prompts.map((p) => p.text)
    assert.equal(bTexts.length, 1, '乙中心只应收到一个同名模型的请求')
    assert.ok(!JSON.stringify(b.prompts).includes('单中心问'))
    assert.equal(aTexts.length, 2, '甲中心应收到单中心问和一个同名问')
    for (const { text, content } of asked) {
      const fromA = aTexts.includes(text)
      assert.notEqual(fromA, bTexts.includes(text), text + ' 只能发给一个中心')
      assert.equal(content, fromA ? '甲回复' : '乙回复')
    }
    assert.ok(a.received.some((p) => p.kind === 'start' && p.model === 'team/same'))
    assert.ok(b.received.some((p) => p.kind === 'start' && p.model === 'team/same'))

    // 配对第二台中心后，旧窗口仍按原目录访问 primary 中心。
    assert.equal((await one.prompt('旧窗口问')).content, '甲回复')
    assert.deepEqual(a.prompts.map((p) => p.text).slice(-1), ['旧窗口问'])
    assert.equal(b.prompts.length, 1)
  }
)

test('在线中心改名只更新所属连接，保留本机备注和模型路由，忽略非法公告', async (t) => {
  const f = await fixture(t, [{ name: '原名' }, { name: '另一中心' }])
  const [a, b] = f.centers
  await f.init()
  const idA = await f.pair(a)
  const idB = await f.pair(b)
  await f.settled([idA, idB])
  await f.act({ type: 'renameCenter', id: idA, alias: '本地显示' })
  const original = a.link()
  const routes = f.workModels()
  assert.ok(routes.length)
  a.hub.setName('新名称')
  await f.until((s) => f.centerOf(s, idA)?.host === '新名称')
  assert.equal(f.centerOf(f.state(), idA)?.alias, '本地显示')
  assert.equal(f.centerOf(f.state(), idB)?.host, '另一中心')
  assert.deepEqual(f.workModels(), routes)
  original.send({ kind: 'hostName', name: '禁止\n换行' })
  original.send({ kind: 'hostName', name: null })
  await wait(60)
  assert.equal(f.centerOf(f.state(), idA)?.host, '新名称')
  assert.equal(a.link(), original)
  assert.equal(a.connections(), 1)
  await f.act({ type: 'renameCenter', id: idA, alias: '' })
  assert.equal(f.centerOf(f.state(), idA)?.title, '新名称')
})

test(
  '独立断开重连、切换与忘记按 centerId 生效，别名与多中心重启持久化',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t, [
      { name: '中心', models: ['team/same', 'team/next'], reply: '甲回复' },
      { name: '中心', models: ['team/same', 'team/next'], reply: '乙回复' }
    ])
    const [a, b] = f.centers
    await f.init()
    const idA = await f.pair(a)
    const idB = await f.pair(b)
    await f.settled([idA, idB])
    const both = f.state()
    assert.equal(both.centers.length, 2)
    assert.equal(f.centerOf(both, idA)!.host, '中心')
    assert.equal(f.centerOf(both, idB)!.host, '中心')

    // 本地备注只改工作机显示，不发送给中心。
    await f.act({ type: 'renameCenter', id: idA, alias: '甲' })
    const renamed = await f.act({ type: 'renameCenter', id: idB, alias: '乙' })
    assert.equal(f.centerOf(renamed, idA)!.alias, '甲')
    assert.equal(f.centerOf(renamed, idB)!.alias, '乙')
    for (const c of [a, b]) {
      assert.ok(!JSON.stringify(c.received).includes('甲'))
      assert.ok(!JSON.stringify(c.received).includes('乙'))
    }
    const { chat: aliased, models: named } = await f.chatWhen(
      (list) =>
        list.length === 4 &&
        list.every((m) => m.name.startsWith('🔗 甲 · ') || m.name.startsWith('🔗 乙 · '))
    )
    assert.deepEqual(
      named.map((m) => m.name).sort(),
      ['🔗 甲 · next', '🔗 甲 · same', '🔗 乙 · next', '🔗 乙 · same'].sort()
    )
    aliased.socket.destroy()

    // 切换选中的中心，两个连接都保持在线。
    let s = await f.act({ type: 'selectCenter', id: idA })
    assert.equal(s.client.id, idA)
    assert.equal(s.client.alias, '甲')
    s = await f.act({ type: 'selectCenter', id: idB })
    assert.equal(s.client.id, idB)
    assert.equal(s.client.alias, '乙')
    assert.ok(s.centers.every((c) => c.status === 'online'))

    // 断开未选中的中心不影响选中中心，目录只保留仍在线中心。
    const bLink = b.link()
    const bConnections = b.connections()
    s = await f.act({ type: 'disconnect', centerId: idA })
    assert.equal(f.centerOf(s, idA)!.status, 'offline')
    assert.equal(f.centerOf(s, idA)!.saved, true)
    assert.equal(f.centerOf(s, idB)!.status, 'online')
    assert.equal(s.client.id, idB)
    assert.equal(b.link(), bLink)
    assert.equal(b.connections(), bConnections)
    const { chat: onlyB, models: onlyBModels } = await f.chatWhen((list) => list.length === 2)
    assert.deepEqual(
      onlyBModels.map((m) => m.name),
      ['🔗 乙 · same', '🔗 乙 · next']
    )
    onlyB.socket.destroy()

    // 只重连指定中心。
    await f.act({ type: 'reconnect', centerId: idA })
    await f.settled([idA, idB])
    assert.equal(f.centerOf(f.state(), idA)!.status, 'online')
    assert.equal(b.link(), bLink)
    assert.equal(b.connections(), bConnections)
    await f.chatWhen((list) => list.length === 4)

    // 未带 centerId 时作用于当前选中的中心。
    s = await f.act({ type: 'selectCenter', id: idA })
    s = await f.act({ type: 'disconnect' })
    assert.equal(f.centerOf(s, idA)!.status, 'offline')
    assert.equal(f.centerOf(s, idB)!.status, 'online')
    await f.act({ type: 'reconnect', centerId: idA })
    await f.settled([idA, idB])

    // 重启后两个中心、备注和配对都恢复并自动连接。
    await f.restart()
    await f.until(
      (state) =>
        state.centers.length === 2 &&
        state.centers.every((c) => c.status === 'online' && c.agents?.includes('pi') === true) &&
        state.centers.some((c) => c.id === idA && c.alias === '甲') &&
        state.centers.some((c) => c.id === idB && c.alias === '乙'),
      '重启后多中心未恢复'
    )
    await f.settled([idA, idB])
    await f.chatWhen(
      (list) =>
        list.length === 4 &&
        list.every((m) => m.name.startsWith('🔗 甲 · ') || m.name.startsWith('🔗 乙 · '))
    )

    // 忘记选中的中心后只保留另一个，仍在线的中心不断开。
    const bLinkAfterRestart = b.link()
    const bConnectionsAfterRestart = b.connections()
    await f.act({ type: 'selectCenter', id: idA })
    s = await f.act({ type: 'forget', centerId: idA })
    assert.equal(s.centers.length, 1)
    assert.equal(s.centers[0].id, idB)
    assert.equal(s.client.id, idB)
    assert.equal(s.client.status, 'online')
    assert.equal(f.centerOf(s, idB)!.alias, '乙')
    assert.equal(b.link(), bLinkAfterRestart)
    assert.equal(b.connections(), bConnectionsAfterRestart)
    assert.match(f.commands.pi!, / --orca-pi$/, '仍有中心时保留 Pi 接管')
    await f.chatWhen((list) => list.length === 2 && list.every((m) => m.name.startsWith('🔗 乙 · ')))

    // 被忘记的中心重启后不会回来。
    await f.restart()
    await f.until(
      (state) =>
        state.centers.length === 1 &&
        state.centers[0].id === idB &&
        state.centers[0].status === 'online' &&
        state.centers[0].alias === '乙',
      '忘记的中心在重启后恢复'
    )
    await f.settled([idB])

    // 忘记最后一个中心，恢复本机命令。
    s = await f.act({ type: 'forget', centerId: idB })
    assert.equal(s.centers.length, 0)
    assert.equal(s.client.saved, false)
    assert.equal(s.client.status, 'idle')
    assert.equal(s.native.status, 'idle')
    assert.deepEqual(f.commands, f.original)
  }
)

test('主配对离线时副中心能读取工作机版本，重启后配对角色不变', async (t) => {
  const f = await fixture(t, [{ name: '主中心' }, { name: '副中心' }], '0.18.5')
  const [primary, second] = f.centers
  await f.init()
  const firstId = await f.pair(primary)
  const secondId = await f.pair(second)
  await f.act({ type: 'renameCenter', id: secondId, alias: '副机' })
  await f.act({ type: 'disconnect', centerId: firstId })
  const reports = () => second.received.filter((p) => p.kind === 'deviceStatus')
  for (const count of [1, 2]) {
    if (count === 2) await f.restart()
    await f.settled([secondId])
    const saved = f.centerOf(f.state(), 'primary')
    assert.ok(saved?.saved && (saved.status === 'idle' || saved.status === 'offline'))
    assert.equal(f.centerOf(f.state(), secondId)?.alias, '副机')
    second.link().send({
      kind: 'nativeFeatures',
      version: 1,
      policyOnly: true,
      deviceUpdates: 1,
      autoUpdate: true,
      release: '0.19.0'
    })
    await f.until(() => reports().length === count)
    const report = reports().at(-1)!
    assert.equal(report.version, '0.18.5')
    assert.equal(report.enabled, false)
    assert.equal(report.managed, false)
    assert.equal(f.state().updates.offered, '')
    assert.ok(!second.received.some((p) => p.kind === 'releaseGet'))
  }
})

test('旧中心证书指纹不匹配后可仅移除本机配对，其他中心不断线，重启后不再恢复', async (t) => {
  const f = await fixture(t, [{ name: '旧中心' }, { name: '可用中心' }])
  const [old, current] = f.centers
  await f.init()
  const oldId = await f.pair(old)
  const currentId = await f.pair(current)
  const link = current.link()
  const secrets = f.services.secrets
  const saved = JSON.parse((await secrets.get('pair'))!)
  const other = await secrets.get('pair-' + currentId)
  assert.ok(other)
  // 旧地址上的服务已换证。用另一个回环中心的端口复现，不接受新证书。
  await secrets.set('pair', JSON.stringify({ ...saved, port: JSON.parse(other).port }))
  await f.act({ type: 'selectCenter', id: oldId })
  old.link().close()
  await f.until((s) => s.client.status === 'offline')
  await f.act({ type: 'reconnect', centerId: oldId })
  await f.until((s) => s.client.status === 'offline' && s.error.includes('证书指纹不匹配'))

  const s = await f.act({ type: 'forget', centerId: oldId })
  assert.equal(s.client.id, currentId)
  assert.equal(s.client.status, 'online')
  assert.deepEqual(
    s.centers.map((c) => c.id),
    [currentId]
  )
  assert.equal(current.link(), link)
  assert.equal(current.connections(), 1)
  assert.equal(await secrets.get('pair'), null)
  assert.ok((await secrets.get('pair-' + currentId)) === other)
  await f.restart()
  const restored = await f.settled([currentId])
  assert.deepEqual(
    restored.centers.map((c) => c.id),
    [currentId]
  )
  assert.equal(restored.error, '')
})

test('项目完全访问按中心隔离，切换中心和重启后互不影响', { timeout: 45000 }, async (t) => {
  const f = await fixture(t, [
    { name: '中心', models: ['team/same', 'team/next'], reply: '甲回复' },
    { name: '中心', models: ['team/same', 'team/next'], reply: '乙回复' }
  ])
  const [a, b] = f.centers
  await f.init()
  const idA = await f.pair(a)
  const idB = await f.pair(b)
  await f.settled([idA, idB])
  await f.act({ type: 'renameCenter', id: idA, alias: '甲' })
  await f.act({ type: 'renameCenter', id: idB, alias: '乙' })

  // 只在甲中心开启当前项目的完全访问。
  await f.act({ type: 'selectCenter', id: idA })
  const atA = await f.until(
    (s) =>
      s.client.id === idA && s.native.status === 'armed' && !!s.native.grantId && !s.client.configuring,
    '等待甲中心就绪'
  )
  assert.equal(atA.native.fullAccess, false)
  const granted = await f.act({
    type: 'setFullAccess',
    fullAccess: true,
    grantId: atA.native.grantId!
  })
  assert.equal(granted.native.fullAccess, true)

  // 切到乙中心时不继承甲中心的完全访问。
  await f.act({ type: 'selectCenter', id: idB })
  const atB = await f.until(
    (s) =>
      s.client.id === idB && s.native.status === 'armed' && !!s.native.grantId && !s.client.configuring,
    '等待乙中心就绪'
  )
  assert.equal(atB.native.fullAccess, false)
  assert.notEqual(atB.native.grantId, atA.native.grantId)

  // 同一窗口里按模型来源分别使用对应中心的执行权限，与当前选中中心无关。
  const { chat, models } = await f.chatWhen(
    (list) => list.some((m) => m.name === '🔗 甲 · same') && list.some((m) => m.name === '🔗 乙 · same')
  )
  assert.ok(models.length >= 2)
  await f.choose(chat, '🔗 甲 · same')
  assert.equal((await chat.prompt('走甲')).content, '甲回复')
  let sessions = f.state().sessions
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].center, '甲')
  assert.equal(a.received.filter((p) => p.kind === 'start').at(-1)!.fullAccess, true)

  await f.act({ type: 'selectCenter', id: idA })
  const stillA = await f.until(
    (s) => s.client.id === idA && s.native.status === 'armed' && !s.client.configuring,
    '等待切回甲中心'
  )
  assert.equal(stillA.native.fullAccess, true)
  await f.choose(chat, '🔗 乙 · same')
  assert.equal((await chat.prompt('走乙')).content, '乙回复')
  sessions = f.state().sessions
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].center, '乙')
  assert.equal(
    b.received.filter((p) => p.kind === 'start').at(-1)!.fullAccess,
    false,
    '甲中心开启完全访问不能带给乙中心的会话'
  )
  assert.equal(
    a.received.filter((p) => p.kind === 'start').at(-1)!.fullAccess,
    true,
    '乙中心会话不能改变甲中心权限'
  )
  assert.deepEqual(
    a.prompts.map((p) => p.text),
    ['走甲']
  )
  assert.deepEqual(
    b.prompts.map((p) => p.text),
    ['走乙']
  )

  // 重启后两个中心的授权仍然各自保留。
  await f.restart()
  await f.settled([idA, idB])
  await f.act({ type: 'selectCenter', id: idA })
  const restoredA = await f.until(
    (s) => s.client.id === idA && s.native.status === 'armed' && !s.client.configuring,
    '等待重启后的甲中心'
  )
  assert.equal(restoredA.native.fullAccess, true)
  await f.act({ type: 'selectCenter', id: idB })
  const restoredB = await f.until(
    (s) => s.client.id === idB && s.native.status === 'armed' && !s.client.configuring,
    '等待重启后的乙中心'
  )
  assert.equal(restoredB.native.fullAccess, false)
})

// ─── 多中心更新：真实中心与真实工作机的隔离回环 ─────────────────────────

const updateTarget = '0.19.0'
const updateCurrent = '0.18.6'
const updateKey = releaseFixture()
const manageable = (u?: DeviceUpdate) =>
  !!u &&
  u.version === updateCurrent &&
  u.phase === 'available' &&
  u.managed === true &&
  u.canUpdate === true

// 工作机只信任随包公钥。与 device-update 相同，仅在本次测试的内存构建里换成临时公钥。
let bundled: Promise<typeof Controller> | undefined
function realController() {
  return (bundled ??= (async () => {
    const bundle = await build({
      entryPoints: [join(import.meta.dirname, '../src/core/controller.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      write: false,
      banner: {
        js:
          "import { createRequire } from 'node:module';const require=createRequire(" +
          JSON.stringify(import.meta.url) +
          ');'
      },
      plugins: [
        {
          name: 'temporary-release',
          setup(b) {
            b.onLoad({ filter: /[\\/]update[\\/]release\.ts$/ }, ({ path }) => ({
              loader: 'ts',
              contents: readFileSync(path, 'utf8').replace(releaseKey, updateKey.publicKey)
            }))
          }
        }
      ]
    })
    const mod = (await import(
      'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
    )) as typeof import('../src/core/controller.ts')
    return mod.Controller
  })())
}

type UpdateInstall = { dir: string; data: Map<string, Buffer>; idle: boolean }

// 每台设备独立临时目录，中心只监听回环端口；配对、上报、下载和安装全部走真实 Controller。
async function updateFixture(t: TestContext) {
  const Real = await realController()
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-multi-update-')))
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
  async function listenLoopback(controller: Controller, name: string) {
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
    return { address: '127.0.0.1', port: endpoint.port, name }
  }
  async function bootCenter(folder: string, name: string) {
    const pluginDir = join(root, folder)
    mkdirSync(pluginDir, { recursive: true })
    for (const [file, content] of updateKey.signed(updateTarget)) {
      const path = join(pluginDir, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
    }
    // 中心也要用临时公钥构建：发布器在提供分片前会先验签整个发行目录。
    const controller = new Real({ binary: 'unused', pluginDir }, base())
    machines.add(controller)
    await controller.init('test-center')
    // 先固定为手动模式，自动更新权由用例按中心单独开启。
    await act(controller, { type: 'setAutoUpdate', enabled: false })
    return { controller, endpoint: await listenLoopback(controller, name) }
  }
  // 工作机凭据与偏好保存在同一份内存存储里，重启后可恢复配对。
  const workData = new Map<string, string>()
  let workPrefs: Parameters<Services['save']>[0] | undefined
  const installs: UpdateInstall[] = []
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
    },
    installUpdate: async (data, dir, idle) => {
      installs.push({ dir, data, idle: idle() })
    }
  }
  async function bootWork() {
    const pluginDir = join(root, 'work')
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(
      join(pluginDir, 'orca-plugin.json'),
      JSON.stringify({ id: 'device-bridge', version: updateCurrent })
    )
    const controller = new Real({ binary: 'unused', pluginDir }, workServices)
    machines.add(controller)
    await controller.init('test')
    return { controller, pluginDir }
  }
  const a = await bootCenter('center-a', '更新中心甲')
  const b = await bootCenter('center-b', '更新中心乙')
  const work = await bootWork()
  async function pair(center: { controller: Controller }) {
    const { invitation } = (await act(center.controller, { type: 'invite' })).host
    await act(work.controller, { type: 'pair', invitation, name: '测试工作机' })
    await untilWork((s) => s.client.status === 'pending', '等待配对确认')
    const queue = center.controller.snapshot().host.pending
    assert.equal(queue.length, 1, '中心未收到配对申请')
    const id = queue[0].id
    await act(center.controller, { type: 'decide', id, accept: true })
    await untilDevice(center.controller, id, (u) => u?.version === updateCurrent, '等待版本上报')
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
      await wait(20)
    }
    assert.fail('等待超时 ' + label)
  }
  function untilWork(ready: (s: State) => boolean, label: string) {
    return until(label, () => ready(work.controller.snapshot()))
  }
  function untilDevice(
    center: Controller,
    id: string,
    ready: (u?: DeviceUpdate) => boolean,
    label = '等待设备更新状态'
  ) {
    return until(label, () => {
      const device = center.snapshot().host.devices.find((d) => d.id === id)
      return !!device && ready(device.update)
    })
  }
  function untilInstalls(label: string) {
    return until(label, () => installs.length > 0)
  }
  return { a, b, work, installs, pair, deviceOf, act, untilWork, untilDevice, untilInstalls }
}

test(
  '主中心离线时副中心仍能自动更新，主中心重连后恢复更新权且不重复安装',
  { timeout: 90000 },
  async (t) => {
    const f = await updateFixture(t)
    const { a, b, work, installs } = f
    const idA = await f.pair(a)
    const idB = await f.pair(b)
    assert.notEqual(idA, idB)
    // 工作机侧的中心编号与中心侧设备编号不同，取配对后选中的编号。
    const peerB = work.controller.snapshot().client.id
    assert.ok(peerB && peerB !== 'primary', '副中心缺少工作机侧编号')
    await f.untilDevice(a.controller, idA, manageable, '主中心未看到可管理的更新状态')
    await f.untilDevice(b.controller, idB, manageable, '副中心未看到可管理的更新状态')
    assert.equal(work.controller.snapshot().updates.offered, updateTarget)

    // 主中心下线，副中心的更新权不受影响。
    await f.act(a.controller, { type: 'stopHost' })
    await f.untilWork(
      (s) =>
        s.centers.some((c) => c.id === 'primary' && c.status === 'offline') &&
        s.centers.some((c) => c.id === peerB && c.status === 'online'),
      '等待主中心离线且副中心在线'
    )
    await f.untilDevice(
      a.controller,
      idA,
      (u) => u?.phase === 'offline' && u.canUpdate === false,
      '主中心设备未标记离线'
    )

    // 副中心开启自动更新即可独立完成下载和安装。
    await f.act(b.controller, { type: 'setAutoUpdate', enabled: true })
    await f.untilDevice(b.controller, idB, (u) => u?.phase === 'waiting', '副中心自动更新未进入等待')
    await f.untilInstalls('副中心自动安装')
    assert.deepEqual([installs[0].dir, installs[0].idle], [work.pluginDir, true])
    assert.ok(installs[0].data.get('orca-plugin.json')!.toString().includes(updateTarget))
    await f.untilDevice(b.controller, idB, (u) => u?.phase === 'available', '副中心自动更新未完成')

    // 主中心恢复监听并自动重连，重新看到真实状态和手动更新权。
    await f.act(a.controller, {
      type: 'startHost',
      address: a.endpoint.address,
      port: a.endpoint.port,
      name: a.endpoint.name,
      autoStart: false
    })
    await f.untilWork(
      (s) => s.centers.some((c) => c.id === 'primary' && c.status === 'online'),
      '主中心重连超时'
    )
    await f.untilDevice(a.controller, idA, manageable, '主中心重连后未恢复更新权')
    assert.equal(f.deviceOf(b.controller, idB).online, true)
    assert.equal(installs.length, 1)
    await wait(4500)
    assert.equal(installs.length, 1, '重连后不得重复安装')
  }
)

test(
  '副中心手动更新与主中心策略互不影响，主中心在线状态和权限保持不变',
  { timeout: 60000 },
  async (t) => {
    const f = await updateFixture(t)
    const { a, b, work, installs } = f
    const idA = await f.pair(a)
    const idB = await f.pair(b)
    await f.untilDevice(a.controller, idA, manageable, '主中心未看到可管理的更新状态')
    await f.untilDevice(b.controller, idB, manageable, '副中心未看到可管理的更新状态')

    // 主中心保持手动策略，副中心独立触发一次完整安装。
    await f.act(b.controller, {
      type: 'updateDevice',
      id: idB,
      current: updateCurrent,
      target: updateTarget
    })
    await f.untilDevice(b.controller, idB, (u) => u?.phase === 'waiting', '副中心手动更新未进入等待')
    assert.equal(work.controller.snapshot().updates.status, 'ready')
    await f.untilInstalls('副中心手动安装')
    assert.deepEqual([installs[0].dir, installs[0].idle], [work.pluginDir, true])
    await f.untilDevice(b.controller, idB, (u) => u?.phase === 'available', '副中心手动更新未完成')

    // 主中心的连接、状态和策略不受副中心安装影响。
    assert.equal(f.deviceOf(a.controller, idA).online, true)
    await f.untilDevice(a.controller, idA, manageable, '主中心状态应保持可用')
    assert.equal(work.controller.snapshot().updates.mode, 'center')
    assert.equal(installs.length, 1)
    await wait(4500)
    assert.equal(installs.length, 1, '一次许可只安装一次')
  }
)
