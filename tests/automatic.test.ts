import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, realpathSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { Controller, type Services } from '../src/core/controller.ts'
import { NativeLease } from '../src/native/lease.ts'
import { Hub, type SecretStore, type Link } from '../src/core/transport.ts'
import { restoreAutomation } from '../src/core/automatic.ts'
import type { State, Action } from '../src/protocol.ts'

function memory(): SecretStore {
  const data = new Map<string, string>()
  return {
    get: async (key) => data.get(key) ?? null,
    set: async (k, v) => {
      data.set(k, v)
    },
    delete: async (key) => {
      data.delete(key)
    }
  }
}

test('损坏偏好不能升级为所有项目或完全访问', () => {
  const base = { pin: 'a'.repeat(64), updates: 'off' as const }
  for (const updates of ['auto', 'center', 'download', 'off']) {
    assert.deepEqual(restoreAutomation({ ...base, updates, rules: [] }), { pin: base.pin, rules: [] })
  }
  const row = { id: '', path: '', model: '', fullAccess: true }
  for (const item of [
    { ...row, path: process.cwd() },
    { ...row, id: 'p' },
    { ...row, model: '--x' },
    { ...row, fullAccess: 1 }
  ]) {
    assert.equal(restoreAutomation({ ...base, rules: [item as typeof row] }).rules.length, 0)
  }
  assert.equal(restoreAutomation({ ...base, pin: 'not-trusted', rules: [row] }).rules.length, 0)
})

test(
  '自动授权限于配对中心和已确认的项目，允许重连、重启、撤销和切换范围',
  { timeout: 35000 },
  async (t) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-automation-')))
    const project = (id: string) => ({ id, name: id, path: join(root, id) })
    const first = project('a'),
      second = project('b')
    mkdirSync(first.path)
    mkdirSync(second.path)
    let focus: State['workspace'] = first
    const source = join(root, 'test.bin')
    writeFileSync(source, 'fixture')
    const directory = join(root, 'native')
    let stored: Parameters<Services['save']>[0] | undefined
    let connection: Link | undefined
    const hub = new Hub(
      memory(),
      () => {},
      (link) => {
        connection = link
        const features = setTimeout(
          () =>
            link.send({
              kind: 'nativeFeatures',
              version: 1,
              release: '0.8.1',
              agy: true,
              agents: ['codex', 'antigravity']
            }),
          100
        )
        link.onClose(() => clearTimeout(features))
        link.onMessage((data) => {
          const p = data as Record<string, unknown>
          if (p.kind === 'nativeModels')
            link.send({
              kind: 'nativeModels',
              sid: p.sid,
              ...(p.agy ? { agy: true, version: '1.6.3' } : {}),
              catalog: { data: [{ model: p.agy ? 'test-agy' : 'test-model' }] }
            })
        })
      }
    )
    let disabled = false
    const original = { codex: 'my-codex --custom', antigravity: '' }
    const commands: import('../src/native/orca-commands.ts').Overrides = { ...original }
    const svc: Services = {
      secrets: memory(),
      commandSettings: () => ({
        read: async () => ({ ...commands }),
        write: async (agent, value) => {
          commands[agent] = value
        }
      }),
      isDisabled: async () => disabled,
      nativeInstall: { directory, source, digest: createHash('sha256').update('fixture').digest('hex') },
      getPrefs: async () => structuredClone(stored || {}),
      save: async (v) => {
        stored = structuredClone(v)
      },
      focus: async () => focus,
      notify: () => {},
      installUpdate: async () => assert.fail('不允许安装')
    }
    const make = () => new Controller({ binary: process.execPath, pluginDir: root }, svc)
    let work = make()
    t.after(async () => {
      await work.shutdown()
      await hub.stop()
      rmSync(root, { force: true, recursive: true, maxRetries: 3 })
    })
    async function act(a: Action) {
      const state = await work.act(a)
      assert.equal(state.error, '', a.type + ' ' + state.error)
      return state
    }
    async function until(predicate: (s: State) => boolean) {
      for (let i = 0; i < 250; i++) {
        const s = work.snapshot()
        if (predicate(s)) return s
        await wait(25)
      }
      assert.fail(work.snapshot().error || '超时 ' + work.snapshot().native.status)
    }
    const armed = () => until((s) => s.native.status === 'armed' && !!s.native.automatic)
    await hub.start('127.0.0.1', 0, '中心')
    await work.init('test')
    await act({ type: 'pair', invitation: hub.invite().invitation, name: '工作机' })
    await until((s) => s.client.status === 'pending')
    await hub.decide(hub.pending()[0].id, true)
    await until((s) => s.client.status === 'online')
    await until((s) => s.client.agents?.includes('antigravity') === true)
    await act({ type: 'configureCommands', target: 'both' })
    const configured = { ...commands }
    assert.notDeepEqual(configured, original)
    assert.equal(work.snapshot().remembered.count, 0)
    assert.equal(work.snapshot().updates.mode, 'off')
    const grant = {
      type: 'armNative' as const,
      model: '',
      fullAccess: true,
      workspaceId: first.id,
      workspacePath: first.path,
      host: '中心',
      remember: 'project' as const
    }
    const active = await act(grant)
    assert.equal(active.remembered.current, true)
    assert.equal(active.native.expires, 0)
    const route = () => JSON.parse(readFileSync(join(directory, 'route.json'), 'utf8'))
    const token = route().token
    focus = { ...first, path: second.path }
    await work.focus()
    assert.equal(work.snapshot().native.status, 'idle')
    assert.equal(work.snapshot().remembered.current, false)
    focus = { ...first, id: 'x' }
    await work.workspaceChanged('x')
    assert.equal(work.snapshot().native.status, 'idle')
    focus = first
    await work.workspaceChanged('a')
    assert.equal((await armed()).native.fullAccess, true)
    assert.notEqual(route().token, token)
    await work.shutdown()
    work = make()
    await work.init('test')
    const reloaded = await armed()
    assert.deepEqual(commands, configured)
    assert.equal(reloaded.updates.mode, 'off')
    assert.equal(reloaded.native.fullAccess, true)
    assert.deepEqual(reloaded.client.agents, ['codex', 'antigravity'])
    assert.equal(route().agyVersion, undefined)
    connection!.close()
    await until((s) => s.client.status === 'offline')
    assert.equal(route().expires, 0)
    assert.equal(work.snapshot().updates.offered, '')
    assert.equal(work.snapshot().updates.status, 'idle')
    assert.deepEqual((await armed()).client.agents, ['codex', 'antigravity'])
    await act({ type: 'stopChat' })
    assert.equal(work.snapshot().remembered.count, 0)
    await work.focus()
    assert.equal(work.snapshot().native.status, 'idle')
    await act({ ...grant, remember: 'all', fullAccess: false })
    focus = second
    await work.workspaceChanged('b')
    const b = await armed()
    assert.equal(b.native.path, second.path)
    assert.equal(b.native.fullAccess, false)
    await act({ type: 'clearRemembered' })
    assert.equal(work.snapshot().native.status, 'idle')
    assert.equal(work.snapshot().remembered.count, 0)
    focus = first
    await work.focus()
    await act({ ...grant, agy: true, both: true })
    assert.equal(route().both, true)
    await work.shutdown()
    work = make()
    // 直接观察监听前的状态，让「过早显示已就绪」稳定复现，不依赖轮询正好撞上异步窗口。
    const beforeListen: string[] = []
    const listen = NativeLease.prototype.listen
    const probe = t.mock.method(NativeLease.prototype, 'listen', function (this: NativeLease) {
      beforeListen.push(work.snapshot().native.status)
      return listen.call(this)
    })
    await work.init('test')
    assert.equal((await armed()).native.both, true)
    probe.mock.restore()
    assert.deepEqual(beforeListen, ['idle'])
    assert.equal(route().agyVersion, '1.6.3')
    await act({ type: 'stopChat' })
    await act({ ...grant, agy: true })
    assert.equal(route().both, false)
    assert.deepEqual(commands, configured)
    disabled = true
    await work.shutdown()
    assert.deepEqual(commands, original)
    // 重新启用不能让旧授权占住尚未配置的入口，用户可以重新点击一键配置。
    disabled = false
    work = make()
    await work.init('test')
    await until((s) => s.client.agents?.includes('antigravity') === true)
    await work.focus()
    await act({ type: 'refresh' })
    assert.equal(work.snapshot().native.status, 'idle')
    assert.equal(work.snapshot().nativeCommands?.antigravity, undefined)
    assert.deepEqual(commands, original)
    await act({ type: 'configureCommands', target: 'both' })
    assert.deepEqual(commands, configured)
    await work.shutdown()
    assert.ok(stored?.automation)
    stored.automation.pin = 'f'.repeat(64)
    work = make()
    await work.init('test')
    const changed = await until((s) => s.client.status === 'online')
    assert.equal(changed.native.status, 'idle')
    assert.equal(changed.remembered.count, 0)
    assert.equal(changed.updates.mode, 'off')
    await act(grant)
    await act({ type: 'stopChat' })
    await act({ type: 'forget' })
    assert.equal(stored.automation?.pin, '')
    assert.equal(work.snapshot().client.saved, false)
  }
)
