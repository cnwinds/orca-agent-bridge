import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Action, State } from '../src/protocol.ts'
import { gate, workstation, type Packet } from './pi-fixture.ts'

const policy = (s: State, fullAccess: boolean): Action => {
  assert.ok(s.native.grantId)
  return { type: 'setFullAccess', grantId: s.native.grantId, fullAccess }
}

// 中心收到消息后不回复，由测试决定这一轮何时调用工具或结束。
async function fixture(t: TestContext) {
  const f = await workstation(t, { agents: ['pi', 'cursor'], onPrompt: () => false })
  const ready = await f.armed('pi', 'cursor')
  const busy = async (text: string, chat?: Awaited<ReturnType<typeof f.pi>>) => {
    chat ??= await f.pi()
    const from = f.of('prompt').length
    const result = chat.prompt(text)
    result.catch(() => {})
    await f.until(() => f.of('prompt').length > from)
    return { chat, result, packet: f.of('prompt').at(-1)! }
  }
  const write = (p: Packet) =>
    f.link().send({
      kind: 'agyTool',
      turn: p.turn,
      sid: p.sid,
      id: randomUUID(),
      tool: 'write_file',
      args: { path: 'test.txt', content: '写入' }
    })
  return Object.assign(f, {
    ready,
    busy,
    write,
    file: join(f.first.path, 'test.txt'),
    projects: () => f.stored()?.trust?.projects
  })
}

test('降权立即结束完全访问，升权保留原任务及其待审批操作', { timeout: 20000 }, async (t) => {
  const f = await fixture(t)
  const { token } = f.route()
  const full = await f.act(policy(f.ready, true))
  assert.equal(full.native.fullAccess, true)
  assert.equal(f.route().token, token)
  const one = await f.busy('测试')
  assert.equal(f.of('start').at(-1)!.fullAccess, true)
  const active = f.work.snapshot()
  assert.equal(active.sessions[0].status, 'busy')
  const down = f.work.act(policy(active, false))
  assert.equal(f.work.snapshot().sessions.length, 0, '降权不等待保存')
  const waiting = await down
  assert.equal(waiting.error, '')
  assert.equal(waiting.native.status, 'armed')
  assert.equal(waiting.native.fullAccess, false)
  assert.match((await one.result).errorMessage, /执行权限已切换/)
  assert.equal(one.chat.socket.destroyed, false)
  assert.ok((await f.work.act(policy(full, true))).error, '旧确认已失效')
  // 同一个窗口直接重发，新会话按新权限启动。
  const two = await f.busy('重发', one.chat)
  assert.equal(f.of('start').at(-1)!.fullAccess, false)
  assert.notEqual(one.packet.sid, two.packet.sid)
  f.write(one.packet)
  f.write(two.packet)
  const pending = await f.until((s) => !!s.sessions[0]?.approval)
  assert.equal(existsSync(f.file), false)
  const changed = await f.act(policy(pending, true))
  assert.equal(changed.native.fullAccess, true)
  assert.equal(changed.sessions[0].access, 'project')
  assert.equal(changed.sessions[0].fullAccess, false)
  const { id } = pending.sessions[0].approval!
  assert.equal(changed.sessions[0].approval?.id, id)
  await f.act({ type: 'approve', id, accept: false })
  const late = await f.work.act({ type: 'approve', id, accept: true })
  assert.ok(late.error)
  assert.equal(existsSync(f.file), false)
  f.link().send({ kind: 'event', sid: two.packet.sid, event: { type: 'complete', text: '正常结束' } })
  assert.equal((await two.result).content, '正常结束')
})

test('完全访问限于当前项目，等待保存时撤回不会被迟到的升权恢复', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  const full = await f.act(policy(f.ready, true))
  assert.deepEqual(f.projects(), [{ id: f.first.id, path: f.first.path, providers: full.client.agents }])
  const ask = await f.act(policy(full, false))
  assert.deepEqual(f.projects(), [])
  const persist = f.services.save
  const delay = gate()
  const saving = gate()
  f.services.save = async (p) => {
    if (p.trust?.projects.length) {
      saving.resolve()
      await delay.promise
    }
    await persist(p)
  }
  const upgrading = f.work.act(policy(ask, true))
  await saving.promise
  assert.equal(f.work.snapshot().native.fullAccess, false)
  const revoked = await f.work.act(policy(ask, false))
  assert.equal(revoked.native.fullAccess, false)
  delay.resolve()
  assert.ok((await upgrading).error)
  assert.equal(f.work.snapshot().native.fullAccess, false)
  assert.deepEqual(f.projects(), [])
})

test('保存失败时不升权，降权仍立即生效，恢复保存后重连保持逐次审批', { timeout: 20000 }, async (t) => {
  const f = await fixture(t)
  const persist = f.services.save
  const failed = async () => {
    throw Error('模拟保存失败')
  }
  f.services.save = failed
  const denied = await f.work.act(policy(f.ready, true))
  assert.ok(denied.error)
  assert.equal(denied.native.fullAccess, false)
  f.services.save = persist
  const full = await f.act(policy(denied, true))
  f.services.save = failed
  const down = await f.work.act(policy(full, false))
  assert.match(down.error, /保存失败/)
  assert.equal(down.native.fullAccess, false)
  assert.deepEqual(down.native.providers, ['pi', 'cursor'])
  f.services.save = persist
  f.link().close()
  await f.until((s) => s.client.status === 'offline')
  const again = await f.armed('pi', 'cursor')
  assert.equal(again.native.fullAccess, false)
  assert.deepEqual(f.projects(), [])
  assert.ok((await f.work.act(policy(down, true))).error)
})

test('项目变化后，之前的确认不能用来升权', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  await f.busy('测试')
  f.focusOn({ ...f.first, id: 'another' })
  const changed = await f.work.act(policy(f.work.snapshot(), true))
  assert.ok(changed.error)
  assert.equal(changed.native.fullAccess, false)
  await f.switchTo(f.second)
  assert.ok((await f.work.act(policy(f.ready, true))).error)
  assert.equal(f.work.snapshot().sessions[0].status, 'busy', '切换项目不影响正在执行的任务')
  assert.ok(f.of('start').every((p) => p.fullAccess === false))
})

test('窗口等待核对项目时优先降权，原消息不会误发到旧会话', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  await f.act(policy(f.ready, true))
  const { projects } = f.services
  const hold = () => {
    const delay = gate()
    const checking = gate()
    f.services.projects = async () => {
      checking.resolve()
      await delay.promise
      return projects()
    }
    return { delay, checking }
  }
  const one = await f.busy('第一条')
  const event = { type: 'complete', text: '完成' }
  f.link().send({ kind: 'event', sid: one.packet.sid, event })
  await one.result
  // 会话已按完全访问启动，核对项目期间降权。
  const sending = hold()
  const old = one.chat.prompt('旧任务')
  await sending.checking.promise
  const after = await f.act(policy(f.work.snapshot(), false))
  assert.equal(after.native.fullAccess, false)
  assert.deepEqual(after.sessions, [])
  sending.delay.resolve()
  assert.match((await old).errorMessage, /执行权限已切换/)
  // 会话尚未启动时降权，启动后按新权限执行。
  await f.act(policy(f.work.snapshot(), true))
  const starting = hold()
  const next = f.busy('新任务', one.chat)
  await starting.checking.promise
  await f.act(policy(f.work.snapshot(), false))
  starting.delay.resolve()
  await next
  assert.deepEqual(
    f.of('start').map((p) => p.fullAccess),
    [true, false]
  )
  assert.equal(f.of('prompt').length, 2)
  assert.ok(f.of('prompt').every((p) => !p.text.endsWith('旧任务')))
})

test('旧版侧栏请求不能授权、启动会话或向窗口注入消息', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  const grant = {
    host: '中心',
    workspaceId: f.first.id,
    workspacePath: f.first.path,
    model: 'team/same',
    agent: 'pi',
    fullAccess: true
  }
  await f.busy('窗口消息')
  // 模拟来自旧版面板的未类型化输入，现在的 Action 不再声明这些操作。
  for (const payload of [
    { type: 'workModels', agent: 'pi' },
    { type: 'startChat', ...grant },
    { type: 'armNative', ...grant, remember: 'all' },
    { type: 'configureCommands', target: 'both' },
    { type: 'send', text: '旧版侧栏消息' }
  ]) {
    const before = f.work.snapshot()
    const after = await f.work.act(payload as unknown as Action)
    assert.match(after.error, /不支持此操作/)
    assert.deepEqual(after.native, before.native)
    assert.deepEqual(after.sessions, before.sessions)
  }
  assert.deepEqual(
    f.of('prompt').map((p) => p.text),
    ['窗口消息']
  )
  assert.equal(f.of('start').length, 1)
})
