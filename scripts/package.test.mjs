import { test } from 'node:test'
import { z } from 'zod'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { cp, mkdir, mkdtemp, readdir, rm, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { builtin } from '../src/cli/packages.ts'
import { runtimeDirectory, verifyTree } from '../src/core/runtime.ts'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

// 在不含开发依赖的临时目录模拟两台 Orca。数据保存在内存，不接入真实密钥或订阅。
const json = z.json()

// 只复用校验过的运行组件。模拟中心的 Pi 目录和模型配置均为本次测试创建。
async function preparePi(path) {
  const dir = join(path, '.pi', 'agent')
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'models.json'),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: 'http://127.0.0.1:1/v1',
          api: 'openai-completions',
          apiKey: 'TEST_ONLY',
          models: [{ id: 'one', name: 'One' }]
        }
      }
    })
  )
  await writeFile(
    join(dir, 'settings.json'),
    JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'one' })
  )
  if (process.platform !== 'win32') return
  for (const id of ['node', 'pi']) {
    const release = builtin(id)
    if (!release) continue
    const name = [id, release.version, release.platform].join('-')
    const src = join(runtimeDirectory(), 'cli', name)
    if (!existsSync(src)) continue
    await verifyTree(src, release, AbortSignal.timeout(30000))
    await cp(src, join(path, 'OrcaDeviceBridge', 'runtime', 'cli', name), { recursive: true })
  }
}
function panelData(name, output) {
  // 与 Orca plugin-panel-bridge 一致，在序列化前检查。JSON.stringify 会吞掉 undefined。
  const result = json.safeParse(output ?? null)
  if (!result.success) throw Error(name + ' answered with a non-JSON value')
  return result.data
}
function machine(url, role) {
  const secrets = new Map(),
    store = new Map(),
    handlers = new Map()
  let worker
  return {
    async start() {
      worker = await import(url + '?role=' + role)
      handlers.clear()
      await worker.default({
        secrets: {
          get: async (k) => secrets.get(k) ?? null,
          set: async (k, v) => secrets.set(k, v),
          delete: async (k) => secrets.delete(k)
        },
        storage: { get: async (k) => store.get(k), set: async (k, v) => store.set(k, v) },
        host: {
          call: async (method) => {
            if (method === 'workspace.readContext') return null
            if (method === 'statusBar.update') return {}
            throw Error(method)
          }
        },
        events: { on() {} },
        panels: {
          handle: (key, fn) => handlers.set(key, fn),
          post: (name, data) => {
            assert.equal(name, 'bridge.changed')
            panelData(name, data)
            assert.ok(!JSON.stringify(data).includes('PRIVATE KEY'))
          }
        }
      })
      for (let i = 0; i < 240; i++) {
        const s = await this.state()
        if (s.runtime.status === 'ready' || s.runtime.status === 'idle') return
        if (s.runtime.status === 'error') assert.fail(s.runtime.message)
        await sleep(50)
      }
      assert.fail('执行器未就绪')
    },
    async stop() {
      await worker?.deactivate()
    },
    async act(type, more = {}) {
      const s = panelData('bridge.act', await handlers.get('bridge.act')({ type, ...more }))
      assert.equal(s.error, '', s.error)
      return s
    },
    async state() {
      return panelData('bridge.state', await handlers.get('bridge.state')())
    },
    async until(status) {
      for (let i = 0; i < 160; i++) {
        const s = await this.state()
        if (s.client.status === status) return s
        await sleep(40)
      }
      assert.fail('等待状态超时 ' + status + ' ' + (await this.state()).error)
    }
  }
}
test('发布包独立运行、批准配对、两端重启后恢复、主动停止后不再监听', { timeout: 40000 }, async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'device-plugin-check-'))
  const centerDir = join(path, 'center'),
    workDir = join(path, 'work')
  const url = pathToFileURL(join(centerDir, 'worker.mjs')).href
  const originalProfile = process.env.ORCA_USER_DATA_PATH,
    originalAppData = process.env.LOCALAPPDATA,
    originalHome = process.env.HOME,
    originalProfileDir = process.env.USERPROFILE
  const center = machine(url, 'host'),
    work = machine(pathToFileURL(join(workDir, 'worker.mjs')).href, 'work')
  try {
    await cp(new URL('../dist/device-bridge/', import.meta.url), centerDir, { recursive: true })
    await cp(centerDir, workDir, { recursive: true })
    const signed = await readFile(join(centerDir, 'release.json'), 'utf8').catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    if (signed) {
      // 仅模拟低版本号，验证完整签名包经实际配对连接下载，不调用系统安装程序。
      const manifestPath = join(workDir, 'orca-plugin.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      await writeFile(manifestPath, JSON.stringify({ ...manifest, version: '0.0.1' }))
    }
    const probe = createServer()
    probe.listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const port = probe.address().port
    await new Promise((r) => probe.close(r))
    await preparePi(path)
    process.env.ORCA_USER_DATA_PATH = path
    process.env.HOME = path
    process.env.USERPROFILE = path
    if (process.platform === 'win32') process.env.LOCALAPPDATA = path
    await Promise.all([center.start(), work.start()])
    assert.equal((await center.state()).host.running, false)
    assert.equal((await center.state()).runtime.status, 'idle')
    assert.equal((await work.state()).runtime.status, 'idle')
    assert.ok((await center.state()).cli.items.every((item) => item.status === 'idle'))
    await center.act('startHost', { name: '备用中心', address: '127.0.0.1', port, autoStart: true })
    assert.equal((await center.state()).host.autoUpdate, true)
    if (signed) {
      // 工作机同时等待另一台设备配对，在本轮验证结束前不进入真实安装。
      probe.listen(0, '127.0.0.1')
      await once(probe, 'listening')
      const workPort = probe.address().port
      await new Promise((resolve) => probe.close(resolve))
      await work.act('startHost', {
        name: '工作机',
        address: '127.0.0.1',
        port: workPort,
        autoStart: false
      })
      await work.act('invite')
    }
    const { invitation } = (await center.act('invite')).host
    await work.act('pair', { name: '工作机', invitation })
    const { client } = await work.until('pending')
    const [pending] = (await center.state()).host.pending
    assert.equal(client.code, pending.code)
    await center.act('decide', { id: pending.id, accept: true })
    await work.until('online')
    if (signed) {
      for (let i = 0; i < 240; i++) {
        const { updates } = await work.state()
        if (updates.status === 'ready' || updates.status === 'error') break
        await sleep(50)
      }
      const { updates } = await work.state()
      assert.equal(updates.offered, JSON.parse(signed).version)
      assert.equal(updates.current, '0.0.1')
      assert.equal(updates.status, 'ready', updates.message || '下载未完成')
      assert.equal(updates.mode, 'auto')
      t.diagnostic('首次连接自动下载完整签名包，工作机忙碌时完成验签并等待空闲。')
      await center.act('setAutoUpdate', { enabled: false })
      for (let i = 0; i < 100 && (await work.state()).updates.status !== 'idle'; i++) await sleep(30)
      assert.equal((await work.state()).updates.status, 'idle')
      assert.equal((await work.state()).updates.mode, 'center')
      await work.act('stopHost')
    }
    assert.deepEqual((await center.state()).host.devices[0].access, {})
    await center.act('setAccess', { id: pending.id, agent: 'pi', models: '*' })
    if (process.platform === 'win32') {
      // 模拟宿主没有命令设置，授权后只会准备启动器，不会接管 Pi。
      const native = join(path, 'OrcaDeviceBridge', 'native')
      const launchers = async () =>
        (await readdir(native, { recursive: true }).catch(() => [])).filter((f) =>
          /[\\/]orca-bridge-[A-Za-z0-9._-]+[.]exe$/.test(f)
        )
      for (let i = 0; i < 300 && !(await launchers()).length; i++) await sleep(50)
      assert.equal((await launchers()).length, 1)
      assert.notEqual((await work.state()).nativeCommands?.pi, 'managed')
      t.diagnostic('确认打包后的 Worker 可在独立目录准备并校验启动器')
    }
    const original = (await center.state()).host
    assert.equal(original.usage.settings.mode, 'observe')
    assert.equal(original.devices[0].usage.today.turns, 0)
    const report = await center.act('setUsage', {
      settings: { ...original.usage.settings, mode: 'off' }
    })
    assert.equal(report.host.usage.settings.mode, 'off')
    assert.equal((await work.state()).host.usage.settings.mode, 'observe')
    t.diagnostic('模拟中心显式关闭统计，工作机保留默认的仅统计模式。')
    await work.stop()
    await center.stop()
    await work.start()
    await work.until('offline')
    await center.start()
    const saved = (await center.state()).host
    assert.equal(saved.autoUpdate, !signed)
    assert.equal(saved.usage.settings.mode, 'off')
    assert.equal(saved.usage.error, undefined)
    const restored = await center.act('setUsage', { settings: original.usage.settings })
    assert.equal(restored.host.devices[0].usage.today.reported, 0)
    assert.equal(saved.port, port)
    assert.equal(saved.running, true)
    assert.equal(saved.devices.length, 1)
    assert.deepEqual(saved.devices[0].access, { pi: '*' })
    await work.until('online')
    await work.act('disconnect')
    await center.act('stopHost')
    await Promise.all([center.stop(), work.stop()])
    await Promise.all([center.start(), work.start()])
    assert.equal((await center.state()).host.running, false)
    assert.equal((await work.state()).client.status, 'idle')
    assert.equal((await work.state()).client.saved, true)
  } finally {
    await Promise.all([work.stop(), center.stop()])
    for (const [key, value] of [
      ['ORCA_USER_DATA_PATH', originalProfile],
      ['LOCALAPPDATA', originalAppData],
      ['HOME', originalHome],
      ['USERPROFILE', originalProfileDir]
    ]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(path, { force: true, recursive: true, maxRetries: 5 })
  }
})
