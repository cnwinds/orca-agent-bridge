import assert from 'node:assert/strict'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { assertReadFailed, faults } from './profile-faults.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { discoverCursorProfiles } from '../src/agents/cursor-profiles.ts'
import { createCursor } from '../src/agents/cursor.ts'
import { ProfilePool } from '../src/core/profile-pool.ts'

const windows = { skip: process.platform !== 'win32', timeout: 30_000 }
const version = '2026.12.04-3564be9'
const original = 'agent-orca.cmd'
const other = 'agent-orca-dev_2.cmd'

// 两条本地模拟命令各自设置标记。没有真实的 Cursor 登录、终端操作或模型请求。
function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge cursor profiles-')))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const app = join(root, 'cursor-agent')
  const runtime = join(app, 'versions', version)
  mkdirSync(runtime, { recursive: true })
  writeFileSync(join(runtime, 'node.exe'), '')
  writeFileSync(
    join(runtime, 'mock.cjs'),
    String.raw`
    const slot = process.env.TEST_SLOT
    const args = process.argv.slice(2)
    if (args.includes('--version')) console.log('2026.12.04-3564be9')
    else if (args.includes('--list-models')) {
      console.log('shared - Shared')
      console.log('only-' + slot + ' - Only ' + slot)
    } else {
      const text = require('node:fs').readFileSync(0, 'utf8').trim()
      const model = args[args.indexOf('--model') + 1]
      const out = value => console.log(JSON.stringify(value))
      out({type:'system',subtype:'init',model})
      out({type:'user',message:{ role:'user',content:[{type:'text',text}] }})
      out({type:'result',subtype:'success',is_error:false,result:slot})
    }
  `
  )
  const system = process.env.SystemRoot!
  const env: NodeJS.ProcessEnv = {
    LOCALAPPDATA: root,
    SystemRoot: system,
    windir: system,
    ComSpec: join(system, 'System32', 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD'
  }
  const log = join(app, 'calls.txt')
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split(/\r?\n/) : [])
  const path = (name: string) => join(app, name)
  function script(name: string, slot: string, mutate = false) {
    writeFileSync(
      path(name),
      [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        'set "TEST_SLOT=' + slot + '"',
        '>>"%~dp0calls.txt" echo %TEST_SLOT% %~2',
        ...(mutate ? ['if "%~2"=="--version" >>"%~f0" echo rem changed'] : []),
        '"' + realpathSync.native(process.execPath) + '" "%~dp0versions\\' + version + '\\mock.cjs" %*',
        'exit /b %errorlevel%',
        ''
      ].join('\r\n')
    )
  }
  script(original, 'one')
  script(other, 'two')
  const input = (model = 'shared') => ({
    cwd: mkdtempSync(join(root, 'query-')),
    model,
    prompt: '模拟消息',
    signal: new AbortController().signal
  })
  const discover = () => discoverCursorProfiles(env)
  return { app, env, calls, path, script, input, discover }
}

test('Cursor 只发现严格命名的本机命令，发现和刷新均不执行', windows, (t) => {
  const f = fixture(t)
  for (const name of [
    'agent.cmd',
    'agent-orca-.cmd',
    'agent-orca--bad.cmd',
    'agent-orca-first.last.cmd',
    'agent-orca-a&b.cmd',
    'agent-orca-a%.cmd',
    'agent-orca-a.bat',
    'agent-orca-' + 'a'.repeat(33) + '.cmd'
  ])
    f.script(name, 'hidden')
  mkdirSync(f.path('agent-orca-dir.cmd'))
  const profiles = f.discover()
  assert.deepEqual(
    profiles.map((p) => p.label),
    [original, other]
  )
  const ids = profiles.map((p) => p.id)
  assert.notEqual(ids[0], ids[1])
  assert.deepEqual(
    f.discover().map((p) => p.id),
    ids
  )
  assert.doesNotMatch(JSON.stringify(profiles), /TEST_SLOT|bridge cursor profiles|mock\.cjs/)
  assert.deepEqual(discoverCursorProfiles({}), [])
  assert.deepEqual(f.calls(), [])
})

test('Cursor 仅探测已选命令，同名模型和独占模型各走所属命令，默认入口不变', windows, async (t) => {
  const f = fixture(t)
  const [first, second] = f.discover().map((p) => p.adapter)
  await assert.rejects(second.run(f.input()))
  assert.deepEqual(f.calls(), [])
  assert.deepEqual(
    (await second.models()).data.map((r) => r.model),
    ['shared', 'only-two']
  )
  assert.equal(await second.run(f.input()), 'two')
  assert.deepEqual(f.calls(), ['two --version', 'two --list-models', 'two --print'])
  assert.deepEqual(
    (await first.models()).data.map((r) => r.model),
    ['shared', 'only-one']
  )
  await assert.rejects(first.run(f.input('only-two')))
  assert.equal(await first.run(f.input()), 'one')
  assert.equal(await second.run(f.input('only-two')), 'two')
  const single = createCursor(f.env)
  await single.models()
  assert.equal(await single.run(f.input()), 'one')
})

test('Cursor 命令改写或删除后旧授权失效，不回落到其他命令', windows, async (t) => {
  const f = fixture(t)
  const [first, selected] = f.discover()
  await selected.adapter.models()
  const before = f.calls()
  f.script(other, 'new')
  await assert.rejects(selected.adapter.run(f.input()), /重新确认/)
  await assert.rejects(selected.adapter.models(), /重新确认/)
  const refreshed = f.discover()
  assert.equal(first.id, refreshed[0].id)
  assert.notEqual(selected.id, refreshed[1].id)
  assert.deepEqual(f.calls(), before)
  await refreshed[1].adapter.models()
  assert.equal(await refreshed[1].adapter.run(f.input()), 'new')
  const last = f.calls()
  unlinkSync(f.path(other))
  await assert.rejects(refreshed[1].adapter.run(f.input()), /重新确认/)
  await assert.rejects(refreshed[1].adapter.models(), /重新确认/)
  assert.deepEqual(f.calls(), last)
  assert.deepEqual(
    f.discover().map((p) => p.label),
    [original]
  )
})

test('Cursor 版本探测期间命令变化，拒绝继续查询模型', windows, async (t) => {
  const f = fixture(t)
  f.script(other, 'two', true)
  const selected = f.discover()[1]
  await assert.rejects(selected.adapter.models(), /重新确认/)
  assert.deepEqual(f.calls(), ['two --version'])
})

test('Cursor 中心仅探测勾选的命令，缓存命令被替换时旧会话和新会话均拒绝', windows, async (t) => {
  const f = fixture(t)
  const signal = new AbortController().signal
  const pool = new ProfilePool('cursor', f.discover, () => {}, signal)
  await pool.refresh()
  const selected = pool.snapshot().accounts!.find((row) => row.label === other)!
  pool.configure(await pool.validate(true, [selected.id]))
  assert.deepEqual(f.calls(), [])
  const models = await pool.catalog(signal)
  assert.deepEqual(
    models.data.map((row) => row.model),
    ['shared', 'only-two']
  )
  const lease = await pool.acquire('shared', signal)
  try {
    assert.equal(await lease.adapter.run(f.input()), 'two')
    f.script(other, 'new')
    await assert.rejects(lease.adapter.run(f.input()), /重新确认/)
    await assert.rejects(pool.acquire('shared', signal))
    assert.deepEqual(f.calls(), ['two --version', 'two --list-models', 'two --print'])
  } finally {
    lease.release()
  }
})

test('Cursor 已选命令变成硬链接或命令目录换成联接后拒绝发现及启动', windows, async (t) => {
  const f = fixture(t)
  const [first, second] = f.discover()
  linkSync(f.path(other), f.path('agent-orca-alias.cmd'))
  assert.deepEqual(
    f.discover().map((p) => p.label),
    [original]
  )
  await assert.rejects(second.adapter.models(), /重新确认/)
  const moved = f.app + '-moved'
  renameSync(f.app, moved)
  symlinkSync(moved, f.app, 'junction')
  assert.deepEqual(f.discover(), [])
  await assert.rejects(first.adapter.models(), /重新确认/)
  assert.deepEqual(f.calls(), [])
})

test('Cursor 未安装、平台不适用或目录缺失时返回空列表', windows, (t) => {
  const f = fixture(t)
  const absent = join(f.app, 'absent')
  assert.deepEqual(discoverCursorProfiles({ ...f.env, LOCALAPPDATA: absent }), [])
  mkdirSync(absent)
  assert.deepEqual(discoverCursorProfiles({ ...f.env, LOCALAPPDATA: absent }), [])
  const fileRoot = join(f.app, 'file-root')
  mkdirSync(fileRoot)
  writeFileSync(join(fileRoot, 'cursor-agent'), '')
  assert.deepEqual(discoverCursorProfiles({ ...f.env, LOCALAPPDATA: fileRoot }), [])
  assert.deepEqual(discoverCursorProfiles({ ...f.env, LOCALAPPDATA: 'relative' }), [])
  assert.deepEqual(discoverCursorProfiles({}), [])
})

test('Cursor 目录枚举或根目录元数据访问失败且无可用结果时报告故障', windows, (t) => {
  const f = fixture(t)
  for (const [method, code] of [
    ['readdirSync', 'EACCES'],
    ['readdirSync', 'EIO'],
    ['lstatSync', 'EPERM'],
    ['realpathSync', 'EACCES']
  ] as const) {
    const restore = faults(t, [{ method, match: (path) => path === f.app, code }])
    assertReadFailed(f.discover, f.app)
    restore()
  }
})

test('Cursor 命令元数据访问失败时保留其他可用命令，全部不可用才报告故障', windows, (t) => {
  const f = fixture(t)
  let restore = faults(t, [
    { method: 'lstatSync', match: (path) => path === f.path(other), code: 'EACCES' }
  ])
  assert.deepEqual(
    f.discover().map((p) => p.label),
    [original]
  )
  restore()
  restore = faults(t, [{ method: 'realpathSync', match: (path) => path === f.path(other), code: 'EIO' }])
  assert.deepEqual(
    f.discover().map((p) => p.label),
    [original]
  )
  restore()
  unlinkSync(f.path(other))
  restore = faults(t, [{ method: 'lstatSync', match: (path) => path === f.path(original), code: 'EIO' }])
  assertReadFailed(f.discover, f.app)
  restore()
  restore = faults(t, [
    { method: 'realpathSync', match: (path) => path === f.path(original), code: 'EPERM' }
  ])
  assertReadFailed(f.discover, f.app)
  restore()
  restore = faults(t, [
    { method: 'openSync', match: (path) => path === f.path(original), code: 'EACCES' }
  ])
  assertReadFailed(f.discover, f.app)
  restore()
})

test('Cursor 命令全部被安全过滤时返回空列表而不是读取故障', windows, (t) => {
  const f = fixture(t)
  unlinkSync(f.path(original))
  linkSync(f.path(other), f.path('agent-orca-alias.cmd'))
  assert.deepEqual(f.discover(), [])
  const single = fixture(t)
  for (const name of [original, other]) unlinkSync(single.path(name))
  writeFileSync(single.path('agent-orca-unverified.cmd'), '')
  writeFileSync(single.path('agent-orca-first.last.cmd'), '')
  assert.deepEqual(single.discover(), [])
})
