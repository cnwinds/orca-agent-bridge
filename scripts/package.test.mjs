import { test } from 'node:test'
import { z } from 'zod'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

// 在不含开发依赖的临时目录模拟两台 Orca。数据保存在内存，不接入真实密钥或订阅。
const json = z.json()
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
        if (s.runtime.status === 'ready') return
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
  const url = pathToFileURL(join(path, 'worker.mjs')).href
  const originalProfile = process.env.ORCA_USER_DATA_PATH,
    originalAppData = process.env.LOCALAPPDATA,
    originalHome = process.env.HOME
  const center = machine(url, 'host'),
    work = machine(url, 'work')
  try {
    await cp(new URL('../dist/device-bridge/', import.meta.url), path, { recursive: true })
    const probe = createServer()
    probe.listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const port = probe.address().port
    await new Promise((r) => probe.close(r))
    await Promise.all([center.start(), work.start()])
    assert.equal((await center.state()).host.running, false)
    if (process.platform === 'win32') {
      process.env.ORCA_USER_DATA_PATH = path
      process.env.LOCALAPPDATA = path
      const installed = await work.act('prepareNative')
      assert.match(installed.native.command, /^"[^"]+" --orca-workspace$/)
      const target = installed.native.command.split('"')[1]
      assert.ok(target.startsWith(join(path, 'OrcaDeviceBridge', 'native') + '\\'))
      assert.ok(target.endsWith('orca-bridge.exe'))
      t.diagnostic('确认打包后的 Worker 可在独立目录准备并校验启动器')
    }
    await center.act('startHost', { name: '备用中心', address: '127.0.0.1', port, autoStart: true })
    const { invitation } = (await center.act('invite')).host
    await work.act('pair', { name: '工作机', invitation })
    const { client } = await work.until('pending')
    const [pending] = (await center.state()).host.pending
    assert.equal(client.code, pending.code)
    await center.act('decide', { id: pending.id, accept: true })
    await work.until('online')
    await work.stop()
    await center.stop()
    await work.start()
    await work.until('offline')
    await center.start()
    const saved = (await center.state()).host
    assert.equal(saved.port, port)
    assert.equal(saved.running, true)
    assert.equal(saved.devices.length, 1)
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
      ['HOME', originalHome]
    ]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(path, { force: true, recursive: true, maxRetries: 5 })
  }
})
