import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { emptyTrust, restoreTrust, trusted, withTrust, type Trust } from '../src/core/trust.ts'
import { NativeLease } from '../src/native/lease.ts'
import { workstation } from './pi-fixture.ts'

test('全部服务并入同一个 Pi Chat，个别目录失败不影响其他服务', { timeout: 20000 }, async (t) => {
  const f = await workstation(t, { agents: ['antigravity', 'codex', 'pi'] })
  const ready = await f.armed('antigravity', 'codex', 'pi')
  assert.deepEqual(ready.nativeCommands, { pi: 'managed' })
  assert.deepEqual(f.commands, { ...f.original, pi: f.commands.pi })
  assert.match(f.commands.pi!, / --orca-pi$/)
  assert.deepEqual(f.route().windows, ['pi'])
  f.serial()
  const chat = await f.pi()
  assert.deepEqual(
    (await chat.models()).map((m) => m.name),
    [
      '🔗 中心 · team/same',
      '🔗 中心 · team/next',
      '🔗 中心 · Codex · same',
      '🔗 中心 · Codex · next',
      '🔗 中心 · Antigravity · same',
      '🔗 中心 · Antigravity · next'
    ].map((name) => name.replace('team/', ''))
  )
  f.failing.add('codex')
  await f.act({ type: 'refresh' })
  // 没有读到的服务沿用上次的目录，同时显示读取失败的原因。
  await f.until((s) => !s.client.configuring && !!s.client.catalogErrors)
  const partial = await f.armed('antigravity', 'codex', 'pi')
  assert.equal(partial.error, '')
  assert.deepEqual(Object.keys(partial.client.catalogErrors ?? {}), ['codex'])
  assert.doesNotMatch(partial.client.catalogErrors!.codex!, /登录/)
  assert.deepEqual(partial.nativeCommands, { pi: 'managed' })
  f.failing.add('antigravity').add('pi')
  await f.act({ type: 'refresh' })
  const none = await f.until((s) => !s.client.configuring && !!s.error)
  assert.match(none.error, /没有可用的中心模型/)
  assert.equal(none.native.status, 'armed')
  assert.deepEqual(none.nativeCommands, { pi: 'managed' }, '临时失败不能悄悄改用本机账号')
  f.failing.clear()
  await f.act({ type: 'refresh' })
  const recovered = await f.armed('antigravity', 'codex', 'pi')
  assert.equal(recovered.error, '')
  assert.equal(recovered.client.catalogErrors, undefined)
  f.serial()
})

test('首次接入时中心没有可用服务，不接管工作机的 Pi', { timeout: 15000 }, async (t) => {
  const f = await workstation(t, { agents: [] })
  f.failing.add('claude')
  f.offer('claude')
  const failed = await f.until((s) => !!s.error)
  assert.equal(failed.native.status, 'idle')
  await f.until((s) => !s.client.configuring)
  assert.deepEqual(f.commands, f.original)
  f.failing.clear()
  await f.act({ type: 'refresh' })
  await f.armed('claude')
  assert.match(f.commands.pi!, / --orca-pi$/)
})

test('同一窗口空闲时可换到另一个中心服务，最近问答随首条消息带过去', { timeout: 20000 }, async (t) => {
  const f = await workstation(t, { agents: ['pi', 'cursor'] })
  await f.armed('pi', 'cursor')
  const chat = await f.pi()
  assert.equal(f.of('start').length, 0, '打开窗口和选择模型不占用中心会话')
  assert.equal((await chat.prompt('第一问')).content, '合成响应')
  assert.equal(f.work.snapshot().sessions[0].agent, 'pi')
  await chat.select('🔗 中心 · next')
  await chat.prompt('第二问')
  assert.equal(f.of('start').length, 1, '同一服务换模型沿用会话')
  await chat.select('🔗 中心 · Cursor · same')
  await chat.prompt('第三问')
  const { sessions } = f.work.snapshot()
  assert.deepEqual(
    sessions.map((s) => [s.agent, s.model, s.label]),
    [['cursor', 'same', 'same']]
  )
  assert.deepEqual(
    f.of('start').map((p) => [p.agent, p.model]),
    [
      ['pi', 'team/same'],
      ['cursor', 'same']
    ]
  )
  const [first, second, third] = f.of('prompt')
  assert.equal(first.text, '第一问')
  assert.equal(second.text, '第二问')
  assert.equal(second.model, 'team/next')
  assert.match(third.text, /第一问[\s\S]*第二问[\s\S]*合成响应[\s\S]*Current message:\n第三问$/)
  chat.socket.destroy()
  await f.until((s) => !s.sessions.length)
})

test('会话进行中目录有变化，等会话结束再同步，失效的模型不能继续使用', { timeout: 20000 }, async (t) => {
  const f = await workstation(t, { agents: ['pi', 'cursor'] })
  await f.armed('pi', 'cursor')
  const chat = await f.pi()
  await chat.select('🔗 中心 · Cursor · same')
  await chat.prompt('测试')
  const probes = f.of('nativeModels').length
  f.offer('pi')
  await f.until((s) => s.client.agents?.length === 1)
  assert.equal(f.of('nativeModels').length, probes, '会话中不能读取目录')
  const next = await f.pi()
  assert.match((await next.prompt('接替')).errorMessage, /请先结束现有会话/)
  chat.socket.destroy()
  await f.armed('pi')
  const third = await f.pi()
  assert.deepEqual(
    (await third.models()).map((m) => m.name),
    ['🔗 中心 · same', '🔗 中心 · next']
  )
  f.serial()
})

test('读取目录时切换项目不影响接入，执行权限按新项目重新确认', { timeout: 15000 }, async (t) => {
  const f = await workstation(t, { agents: ['pi'] })
  const before = await f.armed('pi')
  const { token } = f.route()
  const pending = f.hold()
  await f.act({ type: 'refresh' })
  const resume = await pending
  await f.switchTo(f.second)
  const switched = f.work.snapshot().native
  assert.equal(switched.status, 'armed')
  assert.equal(switched.path, f.second.path)
  assert.notEqual(switched.grantId, before.native.grantId)
  await f.switchTo(null)
  assert.equal(f.work.snapshot().native.grantId, undefined, '没有打开项目时不能修改权限')
  resume()
  await f.armed('pi')
  assert.equal(f.route().token, token)
  assert.equal(Object.hasOwn(f.route(), 'workspace'), false)
  assert.deepEqual(f.of('start'), [])
})

test('完全访问随项目和中心保留，重启后恢复，更换中心后作废', { timeout: 30000 }, async (t) => {
  const f = await workstation(t, { agents: ['codex', 'antigravity'] })
  const ready = await f.armed('codex', 'antigravity')
  assert.equal(ready.native.fullAccess, false)
  await f.act({ type: 'setFullAccess', fullAccess: true, grantId: ready.native.grantId! })
  const { token } = f.route()
  await f.switchTo(f.second)
  assert.equal((await f.armed()).native.fullAccess, false)
  // 相同编号换了目录，或相同目录换了编号，都不是原来确认过的项目。
  await f.switchTo({ ...f.first, path: f.second.path })
  assert.equal((await f.armed()).native.fullAccess, false)
  await f.switchTo({ ...f.first, id: 'x' })
  assert.equal((await f.armed()).native.fullAccess, false)
  await f.switchTo(f.first)
  assert.equal((await f.armed()).native.fullAccess, true)
  assert.equal(f.route().token, token, '切换项目不会断开已打开的窗口')
  // 直接观察监听前的状态，防止过早提示可以新建 Chat。
  const seen: string[] = []
  const { listen } = NativeLease.prototype
  const probe = t.mock.method(NativeLease.prototype, 'listen', function (this: NativeLease) {
    seen.push(f.work.snapshot().native.status)
    return listen.call(this)
  })
  await f.restart()
  assert.equal((await f.armed('codex', 'antigravity')).native.fullAccess, true)
  probe.mock.restore()
  assert.deepEqual(seen, ['idle'])
  f.link().close()
  await f.until((s) => s.client.status === 'offline')
  assert.deepEqual(f.route().windows, [], '断线期间不接受新窗口')
  assert.equal((await f.armed('codex', 'antigravity')).native.fullAccess, true)
  await f.work.shutdown()
  const saved = structuredClone(f.stored()!)
  f.prefs({ ...saved, trust: { ...saved.trust!, pin: 'f'.repeat(64) } })
  await f.restart()
  assert.equal((await f.armed('codex', 'antigravity')).native.fullAccess, false)
  await f.act({ type: 'forget' })
  assert.deepEqual(f.stored()!.trust, emptyTrust())
  assert.deepEqual(f.commands, f.original)
  assert.equal(existsSync(f.first.path), true)
})

test(
  '旧版本接管过的其他窗口在升级后恢复为本机使用，旧的执行授权不再沿用',
  { timeout: 20000 },
  async (t) => {
    const f = await workstation(t, { agents: ['pi', 'cursor'] })
    await f.armed('pi', 'cursor')
    await f.work.shutdown()
    const launcher = f.commands.pi!.replace(/pi$/, '')
    for (const [agent, suffix] of [
      ['codex', 'workspace'],
      ['cursor', 'cursor']
    ] as const) {
      const applied = launcher + suffix
      f.commands[agent] = applied
      await f.secrets.set(
        'bridge-command-' + agent,
        JSON.stringify({ version: 1, agent, original: f.original[agent], applied })
      )
    }
    const rules = [{ id: '', path: '', model: '', fullAccess: true, providers: ['pi', 'cursor'] }]
    f.prefs({
      ...f.stored()!,
      trust: undefined,
      automation: { pin: f.stored()!.trust!.pin, rules }
    } as unknown as ReturnType<typeof f.stored>)
    await f.restart()
    assert.deepEqual(f.commands, { ...f.original, pi: f.commands.pi }, '不必等中心上线')
    assert.equal((await f.armed('pi', 'cursor')).native.fullAccess, false)
    assert.deepEqual(f.work.snapshot().nativeCommands, { pi: 'managed' })
  }
)

test('手动改过的 Pi 命令不会被覆盖，确认后才重新接入', { timeout: 15000 }, async (t) => {
  const f = await workstation(t, { agents: ['pi'] })
  await f.armed('pi')
  const applied = f.commands.pi
  f.commands.pi = 'manual-pi --private'
  await f.act({ type: 'refresh' })
  const changed = await f.armed('pi')
  assert.deepEqual(changed.nativeCommands, { pi: 'changed' })
  assert.equal(f.commands.pi, 'manual-pi --private')
  await f.act({ type: 'keepCommand', target: 'pi' })
  assert.deepEqual((await f.armed('pi')).nativeCommands, { pi: 'managed' })
  assert.equal(f.commands.pi, applied)
  assert.ok(!JSON.stringify(f.work.snapshot()).includes('--private'))
  await f.act({ type: 'disconnect' })
  assert.equal(f.commands.pi, 'manual-pi --private', '断开后恢复为用户最后的设置')
})

test('损坏的授权记录不能放宽权限，新增服务需要重新确认', () => {
  const pin = 'a'.repeat(64)
  const row = { id: 'p', path: process.cwd(), providers: ['pi' as const] }
  const workspace = { id: 'p', path: process.cwd(), name: 'p' }
  for (const item of [
    { ...row, id: '' },
    { ...row, path: 'relative' },
    { ...row, path: '//server/share' },
    { ...row, providers: [] },
    { ...row, providers: ['other'] },
    { ...row, providers: '*' },
    null
  ])
    assert.deepEqual(restoreTrust({ pin, projects: [item] } as unknown as Trust).projects, [])
  assert.deepEqual(restoreTrust({ pin: 'bad', projects: [row] }), emptyTrust())
  assert.deepEqual(restoreTrust({ pin } as Trust), emptyTrust(pin))
  const trust = restoreTrust({ pin, projects: [row] })
  assert.equal(trusted(trust, workspace, ['pi']), true)
  assert.equal(trusted(trust, workspace, ['pi', 'codex']), false)
  assert.equal(trusted(trust, workspace, []), false)
  assert.equal(trusted(trust, { ...workspace, id: 'other' }, ['pi']), false)
  assert.equal(trusted(withTrust(trust, workspace, ['pi', 'codex']), workspace, ['codex']), true)
  assert.deepEqual(withTrust(trust, workspace).projects, [])
})
