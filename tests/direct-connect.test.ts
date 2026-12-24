import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type { TextAgent } from '../src/agents/types.ts'
import { Controller, type Services } from '../src/core/controller.ts'
import { cleanCatalog } from '../src/core/models.ts'
import type { Action, NativeCommand, Provider, State } from '../src/protocol.ts'

const original = { codex: 'local-codex', antigravity: '', pi: '', cursor: 'local-cursor --private TEST' }
const model = { dsh: 'same', opencode: 'same', pi: 'test/glm-5.3-flash', cursor: 'grok-4.7' }

function memory(): Services {
  const data = new Map<string, string>()
  let saved: Parameters<Services['save']>[0] | undefined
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
    getPrefs: async () => structuredClone(saved ?? {}),
    save: async (prefs) => {
      saved = structuredClone(prefs)
    },
    focus: async () => null,
    notify: () => {}
  }
}

async function act(c: Controller, action: Action) {
  const s = await c.act(action)
  assert.equal(s.error, '', action.type + ' ' + s.error)
  return s
}

// 连接与权限变化走真实双端控制器。临时启动器不执行，只有合成目录，不启动任何 CLI。
async function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-direct-')))
  function project(id: string) {
    const path = join(root, id)
    mkdirSync(path)
    return { path, id, name: id }
  }
  const first = project('first')
  const second = project('second')
  let focus = first
  const source = join(root, 'test.bin')
  const directory = join(root, 'native')
  writeFileSync(source, 'fixture')
  const commands = { ...original }
  const writes: NativeCommand[] = []
  let hold: (() => Promise<void>) | undefined
  const services = memory()
  const adapter = (id: keyof typeof model): TextAgent => ({
    id,
    name: id,
    models: async () => cleanCatalog({ data: [{ model: model[id] }] }),
    run: async () => assert.fail('自动连接不得发起模型调用')
  })
  const host = new Controller(
    {
      binary: process.execPath,
      adapters: {
        dsh: adapter('dsh'),
        opencode: adapter('opencode'),
        pi: adapter('pi'),
        cursor: adapter('cursor')
      }
    },
    memory()
  )
  const work = new Controller(
    { binary: process.execPath },
    {
      ...services,
      directChat: true,
      nativeInstall: { directory, source, digest: createHash('sha256').update('fixture').digest('hex') },
      focus: async () => focus,
      commandSettings: () => ({
        read: async () => ({ ...commands }),
        write: async (agent, value) => {
          await hold?.()
          writes.push(agent)
          commands[agent] = value
        }
      })
    }
  )
  t.after(async () => {
    await work.shutdown()
    await host.shutdown()
    rmSync(root, { force: true, recursive: true, maxRetries: 3 })
  })
  const until = async (ready: (s: State) => boolean) => {
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      const s = work.snapshot()
      if (ready(s)) return s
      await wait(10)
    }
    const { client, native, error } = work.snapshot()
    assert.fail(error || '等待工作机同步超时 ' + [client.status, client.agents, native.status].join(' '))
  }
  function synced(...agents: (keyof typeof model)[]) {
    const same = (ids?: Provider[]) =>
      ids?.length === agents.length && agents.every((id) => ids.includes(id))
    return until(
      (s) =>
        s.client.status === 'online' &&
        !s.client.configuring &&
        same(s.client.agents) &&
        (agents.length
          ? s.native.status === 'armed' && s.native.path === focus.path && same(s.native.providers)
          : s.native.status === 'idle')
    )
  }
  await Promise.all([host.init('test'), work.init('test')])
  const address = '127.0.0.1'
  const probe = createServer().listen(0, address)
  await once(probe, 'listening')
  const bound = probe.address()
  assert.ok(bound && typeof bound !== 'string')
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  await act(host, { type: 'startHost', address, port: bound.port, name: '中心', autoStart: false })
  const { invitation } = (await act(host, { type: 'invite' })).host
  await act(work, { type: 'pair', invitation, name: '工作机' })
  const pending = await until((s) => s.client.status === 'pending')
  const { id, code } = host.snapshot().host.pending[0]
  assert.equal(pending.client.code, code)
  await act(host, { type: 'decide', id, accept: true })
  const online = await synced()
  assert.equal(online.client.direct, true)
  assert.equal(online.error, '')
  assert.deepEqual(writes, [], '没有智能体权限时不得接管本机命令')
  return {
    work,
    commands,
    writes,
    services,
    first,
    second,
    synced,
    holdNextWrite() {
      let release!: () => void
      const resume = new Promise<void>((resolve) => {
        release = resolve
      })
      t.after(() => release())
      return new Promise<() => void>((resolve) => {
        hold = () => {
          hold = undefined
          resolve(release)
          return resume
        }
      })
    },
    route: () => JSON.parse(readFileSync(join(directory, 'route.json'), 'utf8')),
    async switchTo(next: typeof first) {
      focus = next
      await work.workspaceChanged(next.id)
    },
    async grant(agent: keyof typeof model, enable = true) {
      if (enable) await act(host, { type: 'hostModels', agent })
      await act(host, { type: 'setAccess', id, agent, models: enable ? [model[agent]] : [] })
    }
  }
}

test('同步时手动断开立即取消连接，写入结束后还原本机命令', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  const hold = f.holdNextWrite()
  await f.grant('pi')
  const resume = await hold
  const pending = act(f.work, { type: 'disconnect' })
  try {
    assert.equal(f.work.snapshot().client.status, 'offline')
  } finally {
    resume()
  }
  const settled = await pending
  assert.equal(settled.native.status, 'idle')
  assert.ok(!settled.client.configuring)
  assert.deepEqual(f.commands, original)
})

test('命令同步期间快速切到其他项目后返回，当前项目仍可自动接入', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  const pending = f.holdNextWrite()
  await f.grant('pi')
  const resume = await pending
  try {
    await Promise.all([f.switchTo(f.second), f.switchTo(f.first)])
  } finally {
    resume()
  }
  const settled = await act(f.work, { type: 'clearError' })
  assert.ok(!settled.client.configuring, '已返回当前项目，自动配置不应卡住')
  assert.equal(settled.native.status, 'armed')
  assert.equal(settled.native.fullAccess, false)
  assert.equal(f.route().workspace, f.first.path)
  assert.deepEqual(f.writes, ['pi'])
})

test(
  '配对后按新增权限接管对应命令，收紧后自动重连并只还原被撤销的入口',
  { timeout: 25000 },
  async (t) => {
    const f = await fixture(t)
    await f.grant('pi')
    const pi = await f.synced('pi')
    assert.equal(pi.error, '')
    assert.equal(pi.native.fullAccess, false)
    assert.equal(pi.native.automatic, true)
    assert.deepEqual(pi.nativeCommands, { pi: 'managed' })
    assert.deepEqual(f.route().windows, ['pi'])
    assert.match(f.commands.pi, / --orca-pi$/)
    assert.deepEqual(f.writes, ['pi'])
    await f.grant('cursor')
    const both = await f.synced('pi', 'cursor')
    assert.equal(both.error, '')
    assert.equal(both.native.fullAccess, false)
    assert.deepEqual(both.nativeCommands, { pi: 'managed', cursor: 'managed' })
    assert.deepEqual(f.route().windows.sort(), ['cursor', 'pi'])
    assert.match(f.commands.cursor, / --orca-cursor$/)
    const cursor = f.commands.cursor
    await f.grant('pi', false)
    const resumed = await f.synced('cursor')
    assert.equal(resumed.error, '')
    assert.deepEqual(resumed.nativeCommands, { cursor: 'managed' })
    assert.deepEqual(f.commands, { ...original, cursor })
    assert.deepEqual(f.writes, ['pi', 'cursor', 'pi'])
    assert.deepEqual(f.route().windows, ['cursor'])
    await f.grant('cursor', false)
    await f.synced()
    assert.deepEqual(f.commands, original)
    assert.equal(await f.services.secrets.get('bridge-command-cursor'), null)
  }
)

test(
  '项目切换和中心新增智能体均不继承更大的执行权限，过期授权不能升权',
  { timeout: 20000 },
  async (t) => {
    const f = await fixture(t)
    await f.grant('pi')
    const first = await f.synced('pi')
    assert.equal(first.native.fullAccess, false)
    const full = await act(f.work, {
      type: 'setFullAccess',
      fullAccess: true,
      grantId: first.native.grantId!
    })
    assert.equal(full.native.fullAccess, true)
    await f.switchTo(f.second)
    const second = await f.synced('pi')
    assert.equal(second.native.fullAccess, false)
    assert.equal(f.route().workspace, f.second.path)
    const stale = await f.work.act({
      type: 'setFullAccess',
      fullAccess: true,
      grantId: first.native.grantId!
    })
    assert.ok(stale.error)
    assert.equal(stale.native.fullAccess, false)
    await f.switchTo(f.first)
    assert.equal((await f.synced('pi')).native.fullAccess, true)
    await f.grant('cursor')
    const expanded = await f.synced('pi', 'cursor')
    assert.equal(expanded.native.fullAccess, false)
    assert.deepEqual((await f.services.getPrefs()).automation?.rules[0].providers, ['pi'])
    assert.deepEqual(f.writes, ['pi', 'cursor'])
  }
)

test(
  '手动断开恢复本机并保留配对，重连自动配置，后续手改不会被重连或断开覆盖',
  { timeout: 20000 },
  async (t) => {
    const f = await fixture(t)
    await f.grant('pi')
    await f.grant('cursor')
    await f.synced('pi', 'cursor')
    const installed = { ...f.commands }
    const disconnected = await act(f.work, { type: 'disconnect' })
    assert.equal(disconnected.client.saved, true)
    assert.equal(disconnected.client.status, 'offline')
    assert.equal(disconnected.native.status, 'idle')
    assert.deepEqual(f.commands, original)
    await act(f.work, { type: 'reconnect' })
    assert.equal((await f.synced('pi', 'cursor')).native.fullAccess, false)
    assert.deepEqual(f.commands, installed)
    const manual = 'manual-cursor --private USER'
    f.commands.cursor = manual
    const changed = await f.work.act({ type: 'disconnect' })
    assert.ok(changed.error)
    assert.deepEqual(changed.nativeCommands, { cursor: 'changed' })
    assert.deepEqual(f.commands, { ...original, cursor: manual })
    const backup = await f.services.secrets.get('bridge-command-cursor')
    assert.ok(backup)
    await act(f.work, { type: 'reconnect' })
    const reconnect = await f.synced('pi', 'cursor')
    assert.ok(reconnect.error)
    assert.deepEqual(reconnect.nativeCommands, { cursor: 'changed', pi: 'managed' })
    assert.deepEqual(f.commands, { ...installed, cursor: manual })
    assert.equal(await f.services.secrets.get('bridge-command-cursor'), backup)
    assert.ok(!JSON.stringify([reconnect, await f.services.getPrefs()]).includes('--private'))
  }
)

test(
  '只授权 DSH 时自动接入 Pi 窗口，共用入口按最后一个授权撤回而恢复',
  { timeout: 25000 },
  async (t) => {
    const f = await fixture(t)
    const active: (keyof typeof model)[] = []
    for (const id of ['dsh', 'opencode', 'pi'] as const) {
      await f.grant(id)
      active.push(id)
      await f.synced(...active)
      assert.deepEqual(f.route().windows, ['pi'])
      assert.equal(f.commands.codex, original.codex)
      assert.deepEqual(f.writes, ['pi'])
    }
    await f.grant('pi', false)
    await f.synced('dsh', 'opencode')
    await f.grant('opencode', false)
    await f.synced('dsh')
    assert.match(f.commands.pi, / --orca-pi$/)
    await f.grant('dsh', false)
    await f.synced()
    assert.deepEqual(f.commands, original)
  }
)
