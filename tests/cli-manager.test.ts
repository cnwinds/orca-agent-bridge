import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { CliManager, type Environment } from '../src/cli/manager.ts'
import { selectedCli } from '../src/cli/active.ts'
import { builtin } from '../src/cli/packages.ts'
import { signFeed, type CliRelease } from '../src/cli/feed.ts'
import { pluginVersion } from '../src/core/version.ts'
import { versions } from '../src/cli/versions.ts'
import { fault } from '../src/core/diagnostics.ts'

test('有登录字样的普通错误和设备拒绝不能把服务状态标成需要登录', async (t) => {
  const { cli } = await fixture(t)
  const row = cli.view.items.find((r) => r.id === 'pi')!
  row.status = 'ready'
  cli.catalogResult('pi', Error('请检查登录、网络和配置。'))
  assert.equal(row.status, 'ready')
  cli.catalogResult('pi', fault('AUTH_FAILED'))
  assert.equal(row.status, 'login')
  cli.catalogResult('pi', fault('ACCESS_DENIED'))
  assert.equal(row.status, 'ready')
  cli.catalogResult('pi', fault('AUTH_FAILED'))
  cli.catalogResult('pi')
  assert.equal(row.status, 'ready')
  assert.match(row.message, /已成功/)
})

const keys = generateKeyPairSync('ed25519')
const key = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const candidate = (version: string, channel: CliRelease['channel'] = 'stable'): CliRelease => ({
  ...builtin('node')!,
  version,
  channel
})
function feed(sequence: number, ...releases: CliRelease[]) {
  return signFeed(
    { schema: 1, bridge: pluginVersion, expires: Date.now() + 60000, sequence, releases },
    keys.privateKey
  )
}
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('等待运行环境状态超时')
}
async function fixture(t: TestContext) {
  const state = {
    raw: '',
    store: null as unknown,
    busy: false,
    broken: '',
    failSave: false,
    afterSave: undefined as (() => void) | undefined,
    calls: [] as string[]
  }
  const env: Environment = {
    notify: () => {},
    busy: () => state.busy,
    key,
    fetch: async () => state.raw,
    load: async () => state.store,
    save: async (value) => {
      if (state.failSave) throw Error('保存失败。')
      state.store = structuredClone(value)
      state.afterSave?.()
    },
    acquire: async (r, signal) => {
      signal.throwIfAborted()
      state.calls.push(r.version)
      if (r.version === state.broken) throw Error('启动自检失败。')
      return { binary: process.execPath, version: r.version, source: 'system' }
    }
  }
  const boot = async () => {
    const cli = new CliManager(env)
    t.after(() => cli.close())
    await cli.init()
    const row = cli.view.items.find((r) => r.id === 'node')!
    await cli.ensure('node')
    return { cli, row }
  }
  const { cli, row } = await boot()
  return { cli, row, state, boot }
}
test('签名更新等待空闲，旧版继续服务，手动回滚后重启仍固定', async (t) => {
  const { cli, row, state, boot } = await fixture(t)
  state.busy = true
  state.raw = feed(1, candidate('24.15.0'))
  await cli.refresh()
  await waitFor(() => row.status === 'pending')
  await cli.ensure('node')
  assert.equal(selectedCli('node')?.version, versions.node)
  state.busy = false
  await waitFor(() => !cli.busy)
  assert.equal(row.current, '24.15.0')
  assert.equal(row.previous, versions.node)
  await cli.act({ type: 'cliAction', id: 'node', op: 'rollback' })
  await waitFor(() => !cli.busy)
  assert.equal(row.current, versions.node)
  assert.equal(row.previous, '24.15.0')
  assert.equal(row.policy, 'pinned')
  await cli.close()
  const restarted = await boot()
  assert.equal(restarted.row.current, versions.node)
  assert.equal(restarted.row.policy, 'pinned')
  assert.equal(restarted.row.previous, '24.15.0')
})
test('固定非内置版本跨多次清单更新仍可复核。测试渠道可退出', async (t) => {
  const { cli, row, state, boot } = await fixture(t)
  state.raw = feed(1, candidate('24.15.0'), candidate('24.17.0', 'beta'))
  await cli.refresh()
  await waitFor(() => !cli.busy)
  assert.equal(row.current, '24.15.0')
  await cli.act({ type: 'cliPolicy', id: 'node', policy: 'beta' })
  await waitFor(() => !cli.busy)
  assert.equal(row.current, '24.17.0')
  await cli.act({ type: 'cliPolicy', id: 'node', policy: 'stable' })
  await waitFor(() => !cli.busy)
  assert.equal(row.current, '24.15.0')
  await cli.act({ type: 'cliPolicy', id: 'node', policy: 'pinned' })
  for (let i = 2; i <= 6; i++) {
    state.raw = feed(i, candidate('24.18.' + i))
    await cli.refresh()
  }
  await cli.close()
  const restarted = await boot()
  assert.equal(restarted.row.current, '24.15.0')
  assert.equal(restarted.row.previous, '24.17.0')
  assert.equal(selectedCli('node')?.version, '24.15.0')
})
test('失败自检、回退序号、同序号替换及持久化失败不会换掉可用程序', async (t) => {
  const { cli, row, state } = await fixture(t)
  state.broken = '24.15.0'
  state.raw = feed(2, candidate(state.broken))
  await cli.refresh()
  await waitFor(() => !cli.busy)
  assert.equal(row.current, versions.node)
  assert.match(row.message, /已保留/)
  assert.deepEqual(JSON.parse(JSON.stringify(cli.view)), cli.view)
  state.raw = state.raw.trimEnd()
  await cli.refresh()
  await waitFor(() => !cli.busy)
  assert.match(cli.view.message, /已核验/)
  const calls = state.calls.length
  state.raw = feed(2, candidate('24.16.0'))
  await cli.refresh()
  assert.match(cli.view.message, /同一序号/)
  state.raw = feed(1, candidate('24.16.0'))
  await cli.refresh()
  assert.match(cli.view.message, /低于/)
  assert.equal(state.calls.length, calls)
  state.broken = ''
  state.failSave = true
  await cli.ensure('node', true)
  assert.equal(selectedCli('node')?.version, versions.node)
  assert.equal(row.current, versions.node)
  assert.equal(row.previous, undefined)
})
test('取消等待中的升级不改版本，关闭清理入口', async (t) => {
  const { cli, row, state } = await fixture(t)
  state.raw = feed(1, candidate('24.15.0'))
  state.busy = true
  await cli.refresh()
  await waitFor(() => row.status === 'pending')
  await cli.act({ type: 'cliAction', id: 'node', op: 'cancel' })
  await waitFor(() => !cli.busy)
  assert.match(row.message, /取消/)
  assert.equal(row.current, versions.node)
  assert.equal(row.status, 'ready')
  await cli.close()
  assert.equal(selectedCli('node'), undefined)
  await assert.rejects(cli.ensure('node'), /停止/)
})
test('正在写入版本时收到取消，保持已验证的活动入口与持久记录', async (t) => {
  const { cli, row, state } = await fixture(t)
  state.raw = feed(1, candidate('24.15.0'))
  state.afterSave = () => {
    if ((state.store as { items: { node: { current: string } } }).items.node.current !== '24.15.0')
      return
    state.afterSave = undefined
    void cli.act({ type: 'cliAction', id: 'node', op: 'cancel' })
  }
  await cli.refresh()
  await waitFor(() => !cli.busy)
  assert.equal(row.current, versions.node)
  assert.equal(selectedCli('node')?.version, versions.node)
  assert.equal(
    (state.store as { items: { node: { current: string } } }).items.node.current,
    versions.node
  )
  assert.match(row.message, /取消/)
})
test('写入期间开始新会话也要等空闲才能切换', async (t) => {
  const { cli, row, state } = await fixture(t)
  state.raw = feed(1, candidate('24.15.0'))
  state.afterSave = () => {
    if ((state.store as { items: { node: { current: string } } }).items.node.current !== '24.15.0')
      return
    state.afterSave = undefined
    state.busy = true
  }
  await cli.refresh()
  await waitFor(() => row.status === 'pending' || !cli.busy)
  assert.equal(row.status, 'pending')
  assert.equal(row.current, versions.node)
  assert.equal(selectedCli('node')?.version, versions.node)
  state.busy = false
  await waitFor(() => !cli.busy)
  assert.equal(selectedCli('node')?.version, '24.15.0')
})
for (const cancel of [false, true]) {
  test(
    '切换过程中收到更新的清单，' + (cancel ? '取消后不重新下载' : '空闲后自动跟进最新版本'),
    async (t) => {
      const { cli, row, state } = await fixture(t)
      state.busy = true
      state.raw = feed(1, candidate('24.15.0'))
      await cli.refresh()
      await waitFor(() => row.status === 'pending')
      for (const i of [2, 3]) {
        state.raw = feed(i, candidate('24.15.' + i))
        await cli.refresh()
      }
      if (cancel) await cli.act({ type: 'cliAction', id: 'node', op: 'cancel' })
      state.busy = false
      await waitFor(() => !cli.busy)
      assert.equal(row.current, cancel ? versions.node : '24.15.3')
      assert.equal(selectedCli('node')?.version, row.current)
      assert.deepEqual(state.calls, [versions.node, '24.15.0', ...(cancel ? [] : ['24.15.3'])])
    }
  )
}
