import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { build } from 'esbuild'
import type { Controller as Machine, Services } from '../src/core/controller.ts'
import { connect } from '../src/core/transport.ts'
import type { Action } from '../src/protocol.ts'
import { files, releaseKey } from '../src/update/release.ts'
import { fixture } from './release-fixture.ts'

const address = '127.0.0.1'
const host = '版本测试中心'
const name = '同名工作机'
const target = '0.10.0'
const key = fixture()
const release = key.signed(target, 512 * 1024 + 21)

// 内存构建替换临时发布公钥和 Git 附件请求，控制器、配对、分片和验签都走真实代码。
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
        b.onLoad({ filter: /[\\/]update[\\/]proof\.ts$/ }, () => ({
          loader: 'ts',
          contents: `export async function gitProof(version) {
            if (version !== '0.19.3') throw Error()
            return Buffer.from('${key.proof(key.signed('0.19.3')).toString('base64')}', 'base64')
          }`
        }))
        b.onLoad({ filter: /[\\/]update[\\/]release\.ts$/ }, ({ path }) => ({
          loader: 'ts',
          contents: readFileSync(path, 'utf8').replace(releaseKey, key.publicKey)
        }))
      }
    }
  ]
})
const { Controller }: typeof import('../src/core/controller.ts') = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
)

async function start(controller: Machine, label: string) {
  const probe = createServer()
  probe.listen(0, address)
  await once(probe, 'listening')
  const endpoint = probe.address()
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  assert.ok(endpoint && typeof endpoint === 'object')
  await act(controller, {
    type: 'startHost',
    address,
    port: endpoint.port,
    name: label,
    autoStart: false
  })
}
async function act(controller: Machine, action: Action) {
  const state = await controller.act(action)
  assert.equal(state.error, '', action.type + ' ' + state.error)
  return state
}
async function until(label: string, ready: () => boolean) {
  const deadline = Date.now() + 10000
  while (!ready()) {
    if (Date.now() > deadline) assert.fail('等待超时 ' + label)
    await sleep(20)
  }
}
function request(id: string, current: string, to = target): Action {
  return { type: 'updateDevice', id, current, target: to }
}

async function setup(t: TestContext, hostVersion = target) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-versions-')))
  const installs: {
    dir: string
    data: Map<string, Buffer>
    idle: boolean
    git?: Buffer
    switchFromGit?: boolean
  }[] = []
  const machines = new Set<Machine>()
  t.after(async () => {
    await Promise.all(Array.from(machines, (m) => m.shutdown()))
    rmSync(base, { recursive: true, force: true })
  })

  // 同一工作机重启时保留配对身份，用新版本清单模拟重新加载。
  function profile(folder: string) {
    const pluginDir = join(base, folder)
    const data = new Map<string, string>()
    const services: Services = {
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
      projects: async () => [],
      focus: async () => null,
      notify: () => {},
      installUpdate: async (bytes, dir, idle, git, switchFromGit) => {
        installs.push({
          dir,
          data: bytes,
          idle: idle(),
          ...(git && { git: git.proof }),
          ...(switchFromGit && { switchFromGit })
        })
      }
    }
    async function boot(version: string) {
      for (const [file, content] of version === target ? release : key.signed(version)) {
        const path = join(pluginDir, file)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, content)
      }
      const c = new Controller({ binary: 'unused', pluginDir }, services)
      machines.add(c)
      await c.init('test-cli')
      return c
    }
    return { boot, pluginDir, services }
  }
  const server = profile('host')
  let prefs: Parameters<Services['save']>[0] | undefined
  server.services.save = async (value) => {
    prefs = value
  }
  server.services.getPrefs = async () => prefs ?? {}
  const center = await server.boot(hostVersion)
  await start(center, host)
  const device = (id: string) => {
    const d = center.snapshot().host.devices.find((d) => d.id === id)
    assert.ok(d)
    return d
  }
  async function pair(folder: string, version: string, source?: 'folder' | 'git') {
    const pc = profile(folder)
    if (source) pc.services.updateSource = async () => source
    const work = await pc.boot(version)
    const { invitation } = (await act(center, { type: 'invite' })).host
    await act(work, { type: 'pair', name, invitation })
    await until('申请配对', () => work.snapshot().client.status === 'pending')
    const [pending] = center.snapshot().host.pending
    assert.equal(pending.name, name)
    assert.equal(pending.code, work.snapshot().client.code)
    const id = pending.id
    await act(center, { type: 'decide', id, accept: true })
    await until('无模型权限时仍需上报插件版本', () => device(id).update?.version === version)
    assert.deepEqual(device(id).access, {})
    assert.deepEqual(work.snapshot().client.agents, [])
    const status = () => device(id).update!
    return { ...pc, id, work, status }
  }
  return { center, server, pair, profile, device, installs, machines }
}

test('0.19.1 不自动触发换源，手动仍能更新文件夹版，其他新版工作机自动更新', async (t) => {
  const { center, pair, installs } = await setup(t, '0.19.3')
  const old = await pair('legacy', '0.19.1')
  assert.equal(old.work.snapshot().updates.mode, 'center')
  assert.equal(old.status().phase, 'available')
  assert.ok(old.status().canUpdate)
  assert.equal(old.status().manualFolderOnly, true)
  await act(center, { type: 'setAutoUpdate', enabled: false })
  await act(center, { type: 'setAutoUpdate', enabled: true })
  const next = await pair('modern', '0.19.2', 'folder')
  const dev = await pair('dev', '0.19.1', 'folder')
  await until('已支持按来源更新的同版本测试副本自动接收', () => dev.status().phase === 'waiting')
  assert.ok(!dev.status().manualFolderOnly)
  await until('新版工作机按自动策略接收文件夹包', () => next.status().phase === 'waiting')
  assert.equal(old.work.snapshot().updates.mode, 'center')
  assert.equal(old.status().phase, 'available')
  assert.equal(installs.length, 0)
  await act(center, request(old.id, '0.19.1', '0.19.3'))
  await until('原文件夹安装仍可在中心发起', () => old.status().phase === 'waiting')
})

test('默认自动传包，只有 Git 安装的工作机首次切换来源，不需要手动指令', async (t) => {
  const { center, pair, installs } = await setup(t, '0.19.3')
  assert.equal(center.snapshot().host.autoUpdate, true)
  const github = await pair('git-installed', '0.19.2', 'git')
  const folder = await pair('folder-installed', '0.19.2', 'folder')
  await until('两种来源均自动验签并等待空闲', () =>
    [github, folder].every((p) => p.status().phase === 'waiting')
  )
  for (const p of [github, folder]) {
    assert.equal(p.work.snapshot().updates.mode, 'auto')
    assert.ok(!p.status().needsSourceChange && !p.status().manualFolderOnly)
  }
  assert.equal(github.status().canSwitchSource, true)
  assert.equal(github.status().source, 'folder')
  assert.match(
    (await center.act({ type: 'setUpdateSource', id: github.id, source: 'original' })).error,
    /更新进行中/
  )
  assert.equal(folder.status().source, 'folder')
  await until('中心传包后自动安装', () => installs.length === 2)
  const next = key.signed('0.19.3')
  assert.deepEqual(
    installs.find((i) => i.dir === github.pluginDir),
    { dir: github.pluginDir, idle: true, data: next, switchFromGit: true }
  )
  assert.deepEqual(
    installs.find((i) => i.dir === folder.pluginDir),
    { dir: folder.pluginDir, idle: true, data: next }
  )
})

test('按设备保存更新来源，关闭自动更新后手动请求也只传对应的包或证明', async (t) => {
  const { center, pair, installs, device, server } = await setup(t, '0.19.3')
  await act(center, { type: 'setAutoUpdate', enabled: false })
  const git = await pair('explicit', '0.19.2', 'git')
  const pkg = await pair('default', '0.19.2', 'git')
  const choose = (id: string, source: 'original' | 'center') =>
    act(center, { type: 'setUpdateSource', id, source })
  await choose(git.id, 'original')
  await choose(pkg.id, 'original')
  await choose(pkg.id, 'center')
  assert.equal(device(git.id).updateSource, 'original')
  assert.equal(device(pkg.id).updateSource, undefined)
  for (const d of [git, pkg]) await act(center, request(d.id, '0.19.2', '0.19.3'))
  await until('两台独立安装', () => installs.length === 2)
  const next = key.signed('0.19.3')
  assert.deepEqual(
    installs.find((i) => i.dir === git.pluginDir),
    { dir: git.pluginDir, idle: true, data: new Map(), git: key.proof(next) }
  )
  assert.deepEqual(
    installs.find((i) => i.dir === pkg.pluginDir),
    { dir: pkg.pluginDir, idle: true, data: next, switchFromGit: true }
  )
  await center.shutdown()
  const restarted = await server.boot('0.19.3')
  if (!restarted.snapshot().host.running) await start(restarted, host)
  const ds = restarted.snapshot().host.devices
  assert.equal(ds.find((d) => d.id === git.id)?.updateSource, 'original')
  assert.equal(ds.find((d) => d.id === pkg.id)?.updateSource, undefined)
})

test('两个签名中心同时在线，断开并移除首个配对后仍可由另一个中心手动安装', async (t) => {
  const { center, pair, profile, installs } = await setup(t)
  const other = await profile('second').boot(target)
  await start(other, '第二中心')
  await act(other, { type: 'setAutoUpdate', enabled: false })
  const current = '0.9.9'
  const { work, status, pluginDir } = await pair('multi', current)
  await start(work, name)
  await act(work, { type: 'invite' })
  const { invitation } = (await act(other, { type: 'invite' })).host
  await act(work, { type: 'pair', name, invitation })
  await until('第二中心待配对', () => work.snapshot().client.status === 'pending')
  const [pending] = other.snapshot().host.pending
  assert.equal(pending.code, work.snapshot().client.code)
  await act(other, { type: 'decide', id: pending.id, accept: true })
  const device = () => other.snapshot().host.devices[0]
  await until(
    '两端分别显示更新策略',
    () => status().phase === 'waiting' && device()?.update?.canUpdate === true
  )
  assert.ok(status().managed && device().update?.managed)
  const selected = work.snapshot().client.id
  assert.notEqual(selected, 'primary')
  const remove: Action = { type: 'forget', centerId: 'primary', offlineOnly: true }
  assert.match((await work.act(remove)).error, /重新确认移除/)
  assert.equal(work.snapshot().centers.find((c) => c.id === 'primary')?.status, 'online')
  await act(work, { type: 'disconnect', centerId: 'primary' })
  await act(work, remove)
  assert.equal(work.snapshot().client.id, selected)
  assert.equal(work.snapshot().centers.length, 1)
  assert.equal(work.snapshot().updates.mode, 'center')
  await act(other, request(pending.id, current))
  await until('第二中心签名包就绪', () => device().update?.phase === 'waiting')
  assert.equal(work.snapshot().updates.status, 'ready')
  assert.equal(installs.length, 0)
  assert.equal(center.snapshot().host.devices[0].online, false)
  await act(work, { type: 'stopHost' })
  await until('手动升级完成', () => installs.length > 0)
  assert.deepEqual(installs, [{ data: release, dir: pluginDir, idle: true }])
})

test(
  '同名工作机仅更新目标，拒绝过期按钮，繁忙时保留已验签的包，离线禁用并在重连后核实新版本',
  { timeout: 45000 },
  async (t) => {
    const { center, pair, device, installs, machines } = await setup(t)
    await act(center, { type: 'setAutoUpdate', enabled: false })
    const a = await pair('a', '0.9.1')
    const b = await pair('b', '0.9.2')
    assert.notEqual(a.id, b.id)
    for (const pc of [a, b]) {
      assert.equal(pc.status().managed, true)
      assert.equal(pc.status().canUpdate, true)
      assert.equal(pc.work.snapshot().updates.mode, 'center')
      assert.equal(pc.status().phase, 'available')
      assert.equal(pc.status().target, target)
      assert.equal(pc.work.snapshot().updates.status, 'idle')
    }
    const update = request(a.id, '0.9.1')
    for (const invalid of [
      request(a.id, '0.9.2'),
      request(a.id, '0.9.1', '0.10.1'),
      request(b.id, '0.9.1'),
      request('unknown', '0.9.1')
    ]) {
      assert.ok((await center.act(invalid)).error)
    }
    // 工作机正在等待另一台设备配对，更新可以先下载，但不能直接重载。
    await start(a.work, name)
    await act(a.work, { type: 'invite' })
    const requested = await act(center, update)
    assert.equal(requested.host.devices.find((d) => d.id === a.id)?.update?.phase, 'requesting')
    // Orca 会拒绝包含 undefined 的 bridge.act 返回值。
    assert.deepEqual(requested, JSON.parse(JSON.stringify(requested)))
    await until('中心收到等待空闲状态', () => a.status().phase === 'waiting')
    assert.equal(a.work.snapshot().updates.status, 'ready')
    assert.equal(a.status().version, '0.9.1')
    assert.equal(a.status().canUpdate, false)
    assert.ok((await center.act(update)).error)
    assert.equal(installs.length, 0)
    await act(a.work, { type: 'stopHost' })
    await until('空闲后调用安装器', () => installs.length > 0)
    assert.deepEqual(installs, [{ dir: a.pluginDir, data: release, idle: true }])
    assert.equal(b.work.snapshot().updates.status, 'idle')
    assert.equal(b.status().phase, 'available')
    await a.work.shutdown()
    machines.delete(a.work)
    await until('目标掉线', () => !device(a.id).online)
    assert.equal(a.status().version, '0.9.1')
    assert.equal(a.status().canUpdate, false)
    assert.ok((await center.act(update)).error)
    const upgraded = await a.boot(target)
    await act(upgraded, { type: 'reconnect' })
    await until('新版重连并重新上报', () => a.status()?.version === target)
    assert.equal(a.status().phase, 'current')
    assert.equal(a.status().canUpdate, false)
    assert.ok((await center.act(update)).error)
    assert.ok((await center.act(request(a.id, target))).error)
    assert.equal(b.status().version, '0.9.2')
    assert.equal(installs.length, 1)
  }
)

test(
  '中心默认自动更新全部工作机，关闭会立即撤销空闲等待，重新开启后一起安装',
  { timeout: 30000 },
  async (t) => {
    const { center, pair, installs } = await setup(t)
    assert.equal(center.snapshot().host.autoUpdate, true)
    const a = await pair('automatic-a', '0.9.2')
    const b = await pair('automatic-b', '0.9.3')
    const ahead = await pair('ahead', '0.11.0')
    await until('新工作机首次连上即等待空闲', () =>
      [a, b].every((pc) => pc.status().phase === 'waiting')
    )
    assert.equal(ahead.status().phase, 'newer')
    assert.ok((await center.act(request(ahead.id, '0.11.0'))).error)
    for (const pc of [a, b]) {
      assert.equal(pc.work.snapshot().updates.mode, 'auto')
      assert.equal(pc.status().managed, true)
      assert.deepEqual(pc.work.snapshot().client.agents, [])
      // 旧工作机面板的动作不能再覆盖中心设置。
      await pc.work.act({ type: 'setUpdates', mode: 'off' } as unknown as Action)
      assert.equal(pc.work.snapshot().updates.mode, 'auto')
    }
    await act(center, { type: 'setAutoUpdate', enabled: false })
    await until('全部工作机停止等待', () => [a, b].every((pc) => pc.status().phase === 'available'))
    assert.ok([a, b, ahead].every((pc) => pc.work.snapshot().updates.mode === 'center'))
    await sleep(3300)
    assert.equal(installs.length, 0)
    await act(center, { type: 'setAutoUpdate', enabled: true })
    await until('全部工作机自动更新', () => installs.length === 2)
    assert.deepEqual(installs.map((i) => i.dir).sort(), [a.pluginDir, b.pluginDir].sort())
    assert.ok(installs.every((i) => i.idle))
  }
)

test(
  '模拟不支持版本上报的旧客户端，中心不能推送，客户端仍能自行请求更新包',
  { timeout: 30000 },
  async (t) => {
    const { center, device } = await setup(t)
    const { invitation } = (await act(center, { type: 'invite' })).host
    let id = ''
    const link = await connect(
      { get: async () => null, set: async () => {}, delete: async () => {} },
      name,
      invitation,
      (code) => {
        const [pending] = center.snapshot().host.pending
        assert.equal(pending.code, code)
        id = pending.id
        void act(center, { type: 'decide', id, accept: true })
      },
      AbortSignal.timeout(10000)
    )
    t.after(() => link.close())
    const messages: Record<string, unknown>[] = []
    link.onMessage((data) => messages.push(data as Record<string, unknown>))
    await until('中心通知可下载版本', () =>
      messages.some((m) => m.kind === 'nativeFeatures' && m.release === target)
    )
    assert.equal(device(id).online, true)
    assert.equal(device(id).update, undefined)
    assert.ok((await center.act(request(id, '0.9.0'))).error)
    const sid = randomUUID()
    link.send({ kind: 'releaseGet', sid, version: target, index: 0, offset: 0 })
    await until('工作机主动拉取首个分片', () =>
      messages.some((m) => m.kind === 'releasePart' && m.sid === sid)
    )
    const part = messages.find((m) => m.kind === 'releasePart' && m.sid === sid)!
    assert.equal(part.error, undefined)
    assert.equal(
      part.body,
      release
        .get(files[0])!
        .subarray(0, 512 * 1024)
        .toString('base64')
    )
    assert.ok(!messages.some((m) => m.kind === 'requestUpdate'))
  }
)

test(
  '旧工作机在中心关闭时不能自行取包，0.9.1 已允许的设备仍可手动更新一次',
  { timeout: 30000 },
  async (t) => {
    const { center, device } = await setup(t)
    await act(center, { type: 'setAutoUpdate', enabled: false })
    const { invitation } = (await act(center, { type: 'invite' })).host
    let id = ''
    const link = await connect(
      { get: async () => null, set: async () => {}, delete: async () => {} },
      name,
      invitation,
      () => {
        id = center.snapshot().host.pending[0].id
        void act(center, { type: 'decide', id, accept: true })
      },
      AbortSignal.timeout(10000)
    )
    t.after(() => link.close())
    const messages: Record<string, unknown>[] = []
    link.onMessage((packet) => messages.push(packet as Record<string, unknown>))
    await until('旧客户端不能收到自动拉取入口', () => messages.some((m) => m.kind === 'nativeFeatures'))
    assert.equal(messages[0].release, '')
    const pull = async () => {
      const sid = randomUUID()
      link.send({ kind: 'releaseGet', sid, index: 0, offset: 0, version: target })
      await until('拉取响应', () => messages.some((m) => m.sid === sid))
      return messages.find((m) => m.sid === sid)!
    }
    assert.equal((await pull()).error, true)
    const status = (enabled: boolean) =>
      link.send({
        kind: 'deviceStatus',
        sid: randomUUID(),
        enabled,
        status: 'idle',
        percent: 0,
        version: '0.9.1'
      })
    status(false)
    await until('旧工作机未授权', () => device(id).update?.phase === 'disabled')
    assert.equal(device(id).update?.managed, false)
    assert.ok((await center.act(request(id, '0.9.1'))).error)
    status(true)
    await until('旧工作机已授权', () => !!device(id).update?.canUpdate)
    assert.equal((await pull()).error, true)
    await act(center, request(id, '0.9.1'))
    await until('补发旧版能力信息', () => messages.some((m) => m.kind === 'requestUpdate'))
    const tail = messages.slice(-2)
    assert.equal(tail[0].kind, 'nativeFeatures')
    assert.equal(tail[0].release, target)
    assert.equal(tail[1].kind, 'requestUpdate')
    assert.ok((await pull()).body)
    await sleep(2050)
    assert.equal((await pull()).error, true)
  }
)

test(
  '中心重启保留更新方式，保存失败不下发，重连和模型授权重发都不改变设置',
  { timeout: 30000 },
  async (t) => {
    const { center, server, machines, pair, installs } = await setup(t)
    await act(center, { type: 'setAutoUpdate', enabled: false })
    const pc = await pair('persist', '0.9.1')
    await act(center, { type: 'setAccess', id: pc.id, agent: 'codex', models: '*' })
    await until('工作机收到授权', () => pc.work.snapshot().client.agents?.includes('codex') === true)
    assert.equal(pc.work.snapshot().updates.mode, 'center')
    const save = server.services.save
    server.services.save = async () => {
      throw Error('模拟保存失败')
    }
    assert.ok((await center.act({ type: 'setAutoUpdate', enabled: true })).error)
    assert.equal(center.snapshot().host.autoUpdate, false)
    server.services.save = save
    await act(pc.work, { type: 'disconnect' })
    await act(pc.work, { type: 'reconnect' })
    await until(
      '重新配对后遵守原策略',
      () => pc.work.snapshot().client.status === 'online' && pc.work.snapshot().updates.mode === 'center'
    )
    assert.equal(pc.work.snapshot().updates.status, 'idle')
    await center.shutdown()
    machines.delete(center)
    const next = await server.boot(target)
    assert.equal(next.snapshot().host.autoUpdate, false)
    assert.equal(installs.length, 0)
  }
)

test(
  '0.9.1 只为允许中心更新的旧设备补发一次，跳过已自动拉取、未授权和拒绝回执',
  { timeout: 30000 },
  async (t) => {
    const { center, device } = await setup(t)
    async function legacy() {
      const { invitation } = (await act(center, { type: 'invite' })).host
      let id = ''
      const link = await connect(
        { get: async () => null, set: async () => {}, delete: async () => {} },
        name,
        invitation,
        () => {
          id = center.snapshot().host.pending[0].id
          void act(center, { type: 'decide', id, accept: true })
        },
        AbortSignal.timeout(10000)
      )
      t.after(() => link.close())
      const packets: Record<string, unknown>[] = []
      const status = (enabled: boolean, status = 'idle') =>
        link.send({
          kind: 'deviceStatus',
          sid: randomUUID(),
          version: '0.9.1',
          enabled,
          status,
          percent: 0
        })
      link.onMessage((data) => {
        const p = data as Record<string, unknown>
        packets.push(p)
        if (p.kind === 'requestUpdate') status(true)
      })
      await until('旧版收到版本公告', () =>
        packets.some((p) => p.kind === 'nativeFeatures' && p.release === target)
      )
      return { status, id, count: () => packets.filter((p) => p.kind === 'requestUpdate').length }
    }
    const allowed = await legacy(),
      auto = await legacy(),
      off = await legacy(),
      unknown = await legacy()
    allowed.status(true)
    allowed.status(true)
    auto.status(true)
    auto.status(true, 'downloading')
    off.status(false)
    await until('旧版已允许设备自动收到一次请求', () => allowed.count() === 1)
    await until('拒绝回执', () => device(allowed.id).update?.phase === 'available')
    await act(center, { type: 'setAccess', id: allowed.id, agent: 'codex', models: '*' })
    auto.status(true, 'error')
    await sleep(550)
    assert.deepEqual([allowed.count(), auto.count(), off.count(), unknown.count()], [1, 0, 0, 0])
    await act(center, { type: 'setAutoUpdate', enabled: false })
    await act(center, { type: 'setAutoUpdate', enabled: true })
    await until('重新开启后再尝试一次', () => allowed.count() === 2 && auto.count() === 1)
    allowed.status(true, 'error')
    auto.status(true, 'error')
    await sleep(550)
    assert.deepEqual([allowed.count(), auto.count(), off.count(), unknown.count()], [2, 1, 0, 0])
  }
)
