import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureControl, listenControl, requestControl } from '../src/control/channel.ts'
import { createDispatch } from '../src/control/dispatch.ts'
import { CommandError } from '../src/control/common.ts'
import { initialState, type Action } from '../src/protocol.ts'

function profile(t: TestContext) {
  const p = mkdtempSync(join(realpathSync.native(tmpdir()), 'orca-control-'))
  t.after(() => rmSync(p, { recursive: true, force: true, maxRetries: 3 }))
  return p
}
const status = { args: ['status'] }
test('默认不启用管理，仅当前档案可调用，禁用和重新初始化不会沿用旧授权', async (t) => {
  const p = profile(t),
    other = profile(t)
  let calls = 0
  const handle = async () => ++calls
  assert.equal(await listenControl(p, handle), undefined)
  assert.throws(() => configureControl('relative', true), CommandError)
  configureControl(p, true)
  const close = await listenControl(p, handle)
  assert.ok(close)
  try {
    configureControl(p, true)
    assert.equal(await requestControl(p, status), 1)
    await assert.rejects(requestControl(other, status), CommandError)
    configureControl(p, false)
    await assert.rejects(requestControl(p, status), CommandError)
    configureControl(p, true)
    await assert.rejects(requestControl(p, status), CommandError)
    assert.equal(calls, 1)
  } finally {
    close()
  }
})
test('跨代关闭不删除新入口，拒绝损坏的管理数据与不受支持的输入', async (t) => {
  const p = profile(t)
  configureControl(p, true)
  const a = await listenControl(p, async () => 1)
  const b = await listenControl(p, async () => 2)
  try {
    a?.()
    assert.equal(await requestControl(p, status), 2)
    await assert.rejects(requestControl(p, { ...status, input: 'extra' }), CommandError)
    await assert.rejects(requestControl(p, { args: ['status\nstop'] }), CommandError)
    await assert.rejects(requestControl(p, { args: ['x'.repeat(66000)] }), CommandError)
    const dir = join(p, 'device-bridge-control')
    const file = join(dir, 'endpoint.json')
    linkSync(file, join(dir, 'copy'))
    await assert.rejects(requestControl(p, status), /不安全/)
    unlinkSync(join(dir, 'copy'))
    if (process.platform !== 'win32') {
      chmodSync(file, 0o644)
      await assert.rejects(requestControl(p, status), /不安全/)
      chmodSync(file, 0o600)
    }
    const route = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...route, token: '0'.repeat(64) }))
    await assert.rejects(requestControl(p, status), CommandError)
  } finally {
    a?.()
    b?.()
  }
})
test('已认证调用中仅明确的可见错误可返回终端', async (t) => {
  const p = profile(t)
  configureControl(p, true)
  const close = await listenControl(p, async ({ args }) => {
    if (args[0] === 'safe') throw new CommandError('操作已取消。')
    throw Error('private-internal')
  })
  try {
    await assert.rejects(requestControl(p, status), /命令执行失败/)
    await assert.rejects(requestControl(p, { args: ['safe'] }), /操作已取消/)
  } finally {
    close?.()
  }
})

function fixture() {
  const state = initialState()
  const actions: Action[] = []
  const project = { id: 'repo::/private/fixture', name: '示例', path: '/private/fixture' }
  state.host.invitation = 'do-not-disclose'
  state.host.pending = [{ id: 'a'.repeat(64), name: '测试', code: '123456' }]
  state.cli = {
    checking: false,
    message: '',
    items: [
      { id: 'pi', status: 'idle', message: '', version: '1.8.0', policy: 'stable' },
      { id: 'kiro', manual: true, status: 'idle', message: '', version: '3.13.0', policy: 'stable' }
    ]
  }
  const dispatch = createDispatch({
    controller: {
      snapshot: () => structuredClone(state),
      workModels: () => [],
      focus: async () => {},
      act: async (a) => {
        actions.push(a)
        return structuredClone(state)
      }
    },
    projects: async () => [project],
    selectProject: (id) => {
      state.workspace = id === project.id ? project : null
    }
  })
  return { call: (...args: string[]) => dispatch({ args }), dispatch, actions, state }
}
test('管理状态不泄露邀请、核对码和本机路径。批准仅从独立输入接受六位核对码', async () => {
  const { call, dispatch, actions } = fixture()
  const output = JSON.stringify(await call('status'))
  assert.doesNotMatch(output, /do-not-disclose|123456|private/)
  const args = ['host', 'approve', 'a'.repeat(12)]
  await assert.rejects(call(...args, '123456'), CommandError)
  await assert.rejects(dispatch({ args, input: '999999' }), CommandError)
  assert.equal(actions.length, 0)
  await dispatch({ args, input: '123456' })
  assert.deepEqual(actions, [{ type: 'decide', id: 'a'.repeat(64), accept: true, code: '123456' }])
})
test('批准时选组仍独立校验六位码，分组编号只允许唯一匹配', async () => {
  const { dispatch, actions, state } = fixture()
  const groupId = '01234567-89ab-4cde-8012-3456789abcde'
  state.host.groups.push({ id: groupId, name: '研发', access: { pi: '*' } })
  const args = ['host', 'approve', 'a'.repeat(12), groupId.slice(0, 12)]
  await assert.rejects(dispatch({ args }), CommandError)
  await assert.rejects(dispatch({ args, input: '999999' }), CommandError)
  await assert.rejects(dispatch({ args: [...args, '123456'], input: '123456' }), CommandError)
  await dispatch({ args, input: '123456' })
  assert.deepEqual(actions, [
    { type: 'decide', id: 'a'.repeat(64), accept: true, code: '123456', groupId }
  ])
})
test('工作区的路径不作为管理编号，项目必须来自此宿主', async () => {
  const { call } = fixture()
  const list = (await call('work', 'projects')) as { id: string }[]
  assert.doesNotMatch(JSON.stringify(list), /private/)
  await assert.rejects(call('work', 'project', 'another'), CommandError)
  const value = await call('work', 'project', list[0].id)
  assert.doesNotMatch(JSON.stringify(value), /private/)
  assert.deepEqual((value as { workspace: unknown }).workspace, list[0])
})
test('运行环境和登录分配拒绝额外参数，列出时不带账号文本', async () => {
  const { state, actions, call } = fixture()
  const id = 'f'.repeat(64)
  state.host.codexPool.accounts = [{ id, label: 'private-login', busy: 0 }]
  for (const args of [
    ['runtime', 'prepare', 'kiro'],
    ['runtime', 'show', 'pi', 'extra'],
    ['runtime', 'policy', 'pi', 'bogus'],
    ['pool', 'codex', 'unknown'],
    ['pool', 'codex', 'off', 'extra'],
    ['runtime', 'refresh', 'extra']
  ])
    await assert.rejects(call(...args), CommandError)
  assert.equal(actions.length, 0)
  await call('runtime', 'prepare', 'pi')
  await call('runtime', 'policy', 'pi', 'pinned')
  assert.doesNotMatch(JSON.stringify(await call('pool', 'codex')), /private-login/)
  await call('pool', 'pi', id)
  assert.deepEqual(actions, [
    { type: 'cliAction', op: 'prepare', id: 'pi' },
    { type: 'cliPolicy', id: 'pi', policy: 'pinned' },
    { type: 'loadCodexAccounts' },
    { type: 'setProfilePool', agent: 'pi', enabled: true, ids: [id] }
  ])
})
test('诊断按条件读取，清空需要二次确认，无法透传任意动作', async () => {
  const { actions, call } = fixture()
  for (const args of [
    ['diagnostics', 'clear'],
    ['diagnostics', 'offset=-1'],
    ['diagnostics', 'device=a', 'device=b'],
    ['diagnostics', 'agent=unknown'],
    ['act', 'invite'],
    ['status', 'invite']
  ])
    await assert.rejects(call(...args), CommandError)
  await call('diagnostics', 'agent=pi', 'offset=20', 'since=0')
  await call('diagnostics', 'clear', 'confirm')
  assert.deepEqual(actions, [
    { type: 'diagnostics', query: { agent: 'pi', offset: 20, since: 0 } },
    { type: 'clearDiagnostics' }
  ])
})
