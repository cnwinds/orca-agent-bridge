import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { providerIds, type Provider } from '../src/protocol.ts'
import { gate, workstation, type Packet, type Workstation } from './pi-fixture.ts'

type Chat = Awaited<ReturnType<Workstation['pi']>>
function respond(chat: Chat, id: string, fields: Packet) {
  chat.socket.write(JSON.stringify({ type: 'extension_ui_response', id, ...fields }) + '\n')
}
async function dialog(chat: Chat, method = 'select', from = 0) {
  const find = () =>
    chat.frames.slice(from).find((e) => e.type === 'extension_ui_request' && e.method === method)
  await chat.until(() => !!find())
  return find()!
}
async function start(t: TestContext, agent: Provider = 'pi') {
  const f = await workstation(t, { agents: [agent], sessions: 4, chat: true, onPrompt: () => false })
  await f.armed(agent)
  const chat = await f.pi()
  const begin = async (c: Chat, text: string) => {
    const count = f.of('prompt').length
    const result = c.prompt(text)
    result.catch(() => {})
    await f.until(() => f.of('prompt').length > count)
    const p = f.of('prompt')[count]
    return {
      result,
      p,
      finish: async () => {
        f.link().send({ kind: 'event', sid: p.sid, event: { type: 'complete', text: '正常结束' } })
        assert.equal((await result).content, '正常结束')
      }
    }
  }
  const edit = (p: Packet, path = 'file.txt', content = '变更') => {
    f.link().send({
      kind: 'agyTool',
      sid: p.sid,
      turn: p.turn,
      id: randomUUID(),
      tool: 'write_file',
      args: { path, content }
    })
  }
  return Object.assign(f, { chat, begin, edit })
}

for (const agent of providerIds.filter((a) => a !== 'codex')) {
  test(
    agent + ' 工作机写入请求经 Pi 卡片确认一次，旧回执不能用于下一次',
    { timeout: 20000 },
    async (t) => {
      const f = await start(t, agent)
      const { chat } = f
      const task = await f.begin(chat, '修改')
      f.edit(task.p)
      const card = await dialog(chat)
      assert.deepEqual(card.options, ['允许本次', '本会话完全访问', '本项目完全访问', '拒绝'])
      assert.match(card.message, /file\.txt/)
      assert.ok(!card.message.includes(f.first.path))
      const id = f.work.snapshot().sessions[0].approval!.id
      assert.ok(!JSON.stringify(card).includes(id))
      respond(chat, card.id, { value: '允许本次' })
      await f.until(() => f.of('agyResult').length === 1)
      assert.equal(f.of('agyResult')[0].error, false)
      assert.ok(existsSync(join(f.first.path, 'file.txt')))
      const at = chat.frames.length
      f.edit(task.p, 'second.txt')
      const second = await dialog(chat, 'select', at)
      respond(chat, card.id, { value: '允许本次' })
      respond(chat, second.id, { value: '拒绝' })
      await f.until(() => f.of('agyResult').length === 2)
      assert.equal(f.of('agyResult')[1].error, true)
      assert.equal(existsSync(join(f.first.path, 'second.txt')), false)
      assert.equal(f.work.snapshot().sessions[0].access, 'ask')
      await task.finish()
      assert.doesNotMatch(JSON.stringify(f.of('prompt')), /完全访问|允许本次/)
    }
  )
}

test('会话二次确认不跨窗口，升权不影响同项目其他任务，撤权关闭执行器', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const other = await f.pi()
  const a = await f.begin(chat, '任务甲')
  const b = await f.begin(other, '任务乙')
  f.edit(a.p)
  const card = await dialog(chat)
  respond(other, card.id, { value: '允许本次' })
  await other.rpc('get_state')
  assert.ok(!existsSync(join(f.first.path, 'file.txt')))
  respond(chat, card.id, { value: '本会话完全访问' })
  const confirm = await dialog(chat, 'confirm')
  assert.notEqual(card.id, confirm.id)
  assert.ok(!existsSync(join(f.first.path, 'file.txt')))
  respond(chat, confirm.id, { confirmed: true })
  const granted = await f.until(() => f.of('agyResult').length === 1)
  assert.equal(granted.sessions.find((s) => s.id === a.p.sid)?.access, 'session')
  assert.equal(granted.sessions.find((s) => s.id === b.p.sid)?.access, 'ask')
  assert.ok(granted.sessions.every((s) => !s.fullAccess && s.status === 'busy'))
  assert.deepEqual(f.stored()?.trust?.projects, [])
  assert.equal(f.of('stop').length, 0)
  await a.finish()
  const next = await f.begin(chat, '继续')
  const current = f.work.snapshot().sessions.find((s) => s.id === next.p.sid)!
  assert.notEqual(next.p.sid, a.p.sid)
  assert.equal(current.fullAccess, true)
  assert.equal(current.access, 'session')
  assert.match(next.p.context, /任务甲/)
  assert.doesNotMatch(next.p.context, /任务乙|本会话完全访问/)
  f.edit(next.p, 'new.txt')
  await f.until(() => f.of('agyResult').length === 2)
  assert.ok(existsSync(join(f.first.path, 'new.txt')))
  await f.act({ type: 'setSessionAccess', id: current.id, fullAccess: false })
  assert.match((await next.result).errorMessage, /执行权限已切换/)
  await b.finish()
  const again = await f.begin(chat, '回到受限模式')
  assert.equal(f.of('start').at(-1)!.fullAccess, false)
  await again.finish()
})

test(
  '权限菜单由本机处理，聊天回复无法直接写入长期授权，管理端改动可被核对',
  { timeout: 20000 },
  async (t) => {
    const f = await start(t)
    const { chat } = f
    assert.equal((await chat.rpc('get_commands')).data.commands[0].name, 'bridge-permissions')
    async function menu() {
      const at = chat.frames.length
      const reply = chat.prompt('/bridge-permissions')
      const card = await dialog(chat, 'select', at)
      respond(chat, card.id, { value: '本项目完全访问' })
      const confirmation = await dialog(chat, 'confirm', at)
      return { confirmation, reply }
    }
    const first = await menu()
    respond(chat, first.confirmation.id, { confirmed: true })
    assert.match((await first.reply).content, /管理端/)
    assert.equal(f.work.snapshot().native.fullAccess, false)
    const second = await menu()
    await f.act({ type: 'setFullAccess', fullAccess: true, grantId: f.work.snapshot().native.grantId! })
    respond(chat, second.confirmation.id, { confirmed: true })
    assert.match((await second.reply).content, /本项目完全访问/)
    assert.equal(f.of('prompt').length, 0)
    const task = await f.begin(chat, '首条任务')
    assert.equal(f.of('start').at(-1)!.fullAccess, true)
    assert.doesNotMatch(JSON.stringify(task.p), /bridge-permissions|完全访问|管理端/)
    await task.finish()
  }
)

test('权限菜单打开期间从侧栏改权，关闭时报告当前策略和实际生效时间', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const reply = chat.prompt('/bridge-permissions')
  const card = await dialog(chat)
  await f.act({ type: 'setFullAccess', fullAccess: true, grantId: f.work.snapshot().native.grantId! })
  respond(chat, card.id, { value: '关闭' })
  assert.match((await reply).content, /本项目完全访问.*下一轮生效/)
  assert.equal(f.of('prompt').length, 0)
})

test('项目授权尚未在管理端确认时可继续在原会话决定待审批操作', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const a = await f.begin(chat, '操作')
  f.edit(a.p)
  const card = await dialog(chat)
  const id = f.work.snapshot().sessions[0].approval!.id
  respond(chat, card.id, { value: '本项目完全访问' })
  const confirm = await dialog(chat, 'confirm')
  const at = chat.frames.length
  respond(chat, confirm.id, { confirmed: true })
  await chat.rpc('get_state')
  const next = chat.frames.slice(at).find((e) => e.method === 'select')
  assert.ok(next, '未完成长期授权，原审批必须仍能在会话中处理')
  assert.notEqual(card.id, next.id)
  assert.match(next.message, /管理端/)
  assert.equal(f.work.snapshot().sessions[0].approval!.id, id)
  assert.equal(f.work.snapshot().sessions[0].access, 'ask')
  respond(chat, next.id, { value: '拒绝' })
  await f.until(() => f.of('agyResult').length === 1)
  assert.equal(existsSync(join(f.first.path, 'file.txt')), false)
  await a.finish()
})

test('侧栏拒绝与聊天确认并发时，迟到的升权不能执行，也不写入会话权限', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const a = await f.begin(f.chat, '测试')
  f.edit(a.p)
  const card = await dialog(f.chat)
  respond(f.chat, card.id, { value: '本会话完全访问' })
  const confirm = await dialog(f.chat, 'confirm')
  const hold = gate()
  const checking = gate()
  const projects = f.services.projects
  f.services.projects = async () => {
    checking.resolve()
    await hold.promise
    return projects()
  }
  respond(f.chat, confirm.id, { confirmed: true })
  await checking.promise
  const id = f.work.snapshot().sessions[0].approval!.id
  await f.act({ type: 'approve', id, accept: false })
  hold.resolve()
  await f.until(() => f.of('agyResult').length === 1)
  assert.equal(f.work.snapshot().sessions[0].access, 'ask')
  assert.equal(f.of('agyResult')[0].error, true)
  assert.equal(existsSync(join(f.first.path, 'file.txt')), false)
  await a.finish()
})

test('菜单授予和撤销只对原窗口有效，下一轮执行器核实成功才显示已开启', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const run = async (choice: string) => {
    const at = chat.frames.length
    const reply = chat.prompt('/bridge-permissions')
    const card = await dialog(chat, 'select', at)
    assert.ok(card.options.includes(choice))
    respond(chat, card.id, { value: choice })
    const confirm = await dialog(chat, 'confirm', at)
    respond(chat, confirm.id, { confirmed: true })
    return reply
  }
  assert.match((await run('本会话完全访问')).content, /下一轮/)
  const task = await f.begin(chat, '首条任务')
  assert.equal(f.work.snapshot().sessions[0].access, 'session')
  assert.equal(f.work.snapshot().sessions[0].fullAccess, true)
  assert.equal(f.of('start').length, 2)
  await task.finish()
  assert.match((await run('撤销本会话完全访问')).content, /撤销/)
  assert.equal(f.work.snapshot().sessions.length, 0)
  const next = await f.begin(chat, '再次发送')
  assert.equal(f.work.snapshot().sessions[0].fullAccess, false)
  assert.doesNotMatch(JSON.stringify(f.of('prompt')), /bridge-permissions|完全访问/)
  await next.finish()
})

test('菜单确认后取消，延迟完成的项目核对不得升权', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const reply = chat.prompt('/bridge-permissions')
  const card = await dialog(chat)
  respond(chat, card.id, { value: '本会话完全访问' })
  const confirm = await dialog(chat, 'confirm')
  const hold = gate()
  const checking = gate()
  const projects = f.services.projects
  f.services.projects = async () => {
    checking.resolve()
    await hold.promise
    return projects()
  }
  respond(chat, confirm.id, { confirmed: true })
  await checking.promise
  await chat.rpc('abort')
  hold.resolve()
  assert.equal((await reply).stopReason, 'aborted')
  await chat.rpc('get_state')
  assert.equal(f.work.snapshot().sessions[0].access, 'ask')
  assert.equal(f.of('prompt').length, 0)
})

test('工作机 90 秒超时拒绝后旧卡片失效，确认不能影响下一条审批', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const task = await f.begin(chat, '工作')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.edit(task.p)
  const card = await dialog(chat)
  respond(chat, card.id, { value: '本会话完全访问' })
  const confirm = await dialog(chat, 'confirm')
  t.mock.timers.tick(90000)
  t.mock.timers.reset()
  await f.until(() => f.of('agyResult').length === 1)
  assert.equal(f.of('agyResult')[0].error, true)
  const from = chat.frames.length
  f.edit(task.p, 'safe.txt')
  const next = await dialog(chat, 'select', from)
  respond(chat, confirm.id, { confirmed: true })
  respond(chat, next.id, { value: '拒绝' })
  await f.until(() => f.of('agyResult').length === 2)
  assert.equal(f.work.snapshot().sessions[0].access, 'ask')
  assert.equal(existsSync(join(f.first.path, 'file.txt')), false)
  assert.equal(existsSync(join(f.first.path, 'safe.txt')), false)
  await task.finish()
})

test('敏感正文和过大的差异保留给本机管理端，不能批准遮盖的内容', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const a = await f.begin(f.chat, '测试')
  for (const text of ['password=PRIVATE_MARKER', '超'.repeat(2600)]) {
    const at = f.chat.frames.length
    f.edit(a.p, 'test.txt', text)
    const s = await f.until((s) => !!s.sessions[0]?.approval)
    await f.chat.rpc('get_state')
    const frames = f.chat.frames.slice(at)
    const card = frames.find((e) => e.method === 'select')!
    assert.deepEqual(card.options, ['在工作机核对', '拒绝'])
    assert.match(JSON.stringify(frames), /work approval/)
    assert.ok(!JSON.stringify(frames).includes(text))
    respond(f.chat, card.id, { value: '允许本次' })
    await f.chat.rpc('get_state')
    assert.equal(f.work.snapshot().sessions[0].approval?.id, s.sessions[0].approval!.id)
    await f.act({ type: 'approve', id: s.sessions[0].approval!.id, accept: false })
  }
  await a.finish()
})

test('侧栏可授权本次并开启会话访问，撤销后排队的旧确认不能重新升权', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const a = await f.begin(f.chat, '操作')
  f.edit(a.p)
  const original = await dialog(f.chat)
  const view = f.work.snapshot().sessions[0]
  const id = view.id
  const allowed = await f.act({ type: 'approve', id: view.approval!.id, accept: true, scope: 'session' })
  assert.equal(allowed.sessions[0].access, 'session')
  assert.equal(allowed.sessions[0].fullAccess, false)
  await f.until(() => f.of('agyResult').length === 1)
  respond(f.chat, original.id, { value: '拒绝' })
  assert.equal(f.of('agyResult')[0].error, false)
  await a.finish()
  await f.act({ type: 'setSessionAccess', id, fullAccess: false })
  const upgrading = f.work.act({ type: 'setSessionAccess', id, fullAccess: true })
  await f.act({ type: 'setSessionAccess', id, fullAccess: false })
  assert.match((await upgrading).error, /已变化/)
  assert.equal(f.work.snapshot().sessions[0].access, 'ask')
  const enabled = await f.act({ type: 'setSessionAccess', id, fullAccess: true })
  assert.equal(enabled.sessions[0].access, 'session')
  await f.restart()
  const after = await f.armed('pi')
  assert.equal(after.native.fullAccess, false)
  assert.deepEqual(after.sessions, [])
})
