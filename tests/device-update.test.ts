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

// 仅在本次测试的内存构建里指定临时公钥，控制器、配对、分片和验签都走真实代码。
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

async function setup(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-versions-')))
  const installs: { dir: string; data: Map<string, Buffer>; idle: boolean }[] = []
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
      focus: async () => null,
      notify: () => {},
      installUpdate: async (bytes, dir, idle) => {
        installs.push({ dir, data: bytes, idle: idle() })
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
  const center = await profile('host').boot(target)
  await start(center, host)
  const device = (id: string) => {
    const d = center.snapshot().host.devices.find((d) => d.id === id)
    assert.ok(d)
    return d
  }
  async function pair(folder: string, version: string) {
    const pc = profile(folder)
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
  return { center, pair, device, installs, machines }
}

test(
  '同名工作机仅更新目标，拒绝过期按钮，繁忙时保留已验签的包，离线禁用并在重连后核实新版本',
  { timeout: 45000 },
  async (t) => {
    const { center, pair, device, installs, machines } = await setup(t)
    const a = await pair('a', '0.9.1')
    const b = await pair('b', '0.9.2')
    assert.notEqual(a.id, b.id)
    for (const pc of [a, b]) {
      await act(pc.work, {
        type: 'setUpdates',
        connection: pc.work.snapshot().updates.connection,
        mode: 'center'
      })
      await until('允许中心更新', () => pc.status().canUpdate)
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
    await act(center, update)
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

test('关闭更新、仅手动安装或工作机版本更高时，中心不能强制安装', { timeout: 30000 }, async (t) => {
  const { center, pair, installs } = await setup(t)
  const old = await pair('old', '0.9.1')
  const ahead = await pair('ahead', '0.11.0')
  await act(ahead.work, {
    type: 'setUpdates',
    connection: ahead.work.snapshot().updates.connection,
    mode: 'center'
  })
  assert.equal(ahead.status().phase, 'newer')
  assert.equal(ahead.status().canUpdate, false)
  assert.ok((await center.act(request(ahead.id, '0.11.0'))).error)
  const update = request(old.id, '0.9.1')
  await act(old.work, {
    type: 'setUpdates',
    connection: old.work.snapshot().updates.connection,
    mode: 'off'
  })
  await until('关闭更新', () => old.status().phase === 'disabled')
  assert.ok((await center.act(update)).error)
  await act(old.work, {
    type: 'setUpdates',
    connection: old.work.snapshot().updates.connection,
    mode: 'download'
  })
  await until('工作机手动安装就绪', () => old.work.snapshot().updates.status === 'ready')
  assert.equal(old.status().canUpdate, false)
  assert.ok((await center.act(update)).error)
  assert.equal(old.work.snapshot().updates.mode, 'download')
  assert.equal(installs.length, 0)
})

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

test('在空闲倒计时内关闭更新，即使保存偏好耗时也不会开始重载', { timeout: 30000 }, async (t) => {
  const { center, pair, installs } = await setup(t)
  const pc = await pair('slow-save', '0.9.1')
  await act(pc.work, {
    type: 'setUpdates',
    connection: pc.work.snapshot().updates.connection,
    mode: 'center'
  })
  await until('工作机开放更新', () => pc.status().canUpdate)
  await act(center, request(pc.id, '0.9.1'))
  await until('等待安装', () => pc.status().phase === 'waiting')
  pc.services.save = async () => {
    await sleep(3200)
  }
  await act(pc.work, {
    type: 'setUpdates',
    connection: pc.work.snapshot().updates.connection,
    mode: 'off'
  })
  await until('关闭更新', () => pc.status().phase === 'disabled')
  assert.equal(pc.work.snapshot().updates.status, 'idle')
  assert.equal(installs.length, 0)
})

test('旧连接的授权无效，保存失败的更新方式不会随下一次保存写回', { timeout: 30000 }, async (t) => {
  const { pair } = await setup(t)
  const pc = await pair('retry-save', '0.9.1')
  const { work } = pc
  const stale = work.snapshot().updates.connection
  await act(work, { type: 'disconnect' })
  await act(work, { type: 'reconnect' })
  await until('同名中心的新连接', () => work.snapshot().client.status === 'online')
  const connection = work.snapshot().updates.connection
  assert.ok(connection && connection !== stale)
  assert.ok((await work.act({ type: 'setUpdates', mode: 'center', connection: stale })).error)
  const saved: string[] = []
  let rejectSave: (() => void) | undefined
  pc.services.save = async ({ automation }) => {
    if (!rejectSave) {
      await new Promise<void>((_, reject) => {
        rejectSave = () => reject(Error('模拟保存失败'))
      })
    }
    saved.push(automation!.updates)
  }
  const enable = work.act({ type: 'setUpdates', connection, mode: 'center' })
  await until('授权尚未保存', () => !!rejectSave)
  const clear = work.act({ type: 'clearRemembered' })
  rejectSave!()
  await Promise.all([enable, clear])
  assert.equal(work.snapshot().updates.mode, 'off')
  assert.deepEqual(saved, ['off'])
  assert.equal(pc.status()?.canUpdate, false)
})
