import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type { Provider } from '../src/protocol.ts'
import { gate, workstation, type Packet } from './pi-fixture.ts'

// 模拟支持多会话的中心。每一轮何时结束由测试决定。
async function fixture(t: TestContext, sessions = 8, agents: Provider[] = ['pi', 'cursor']) {
  const f = await workstation(t, { agents, sessions, onPrompt: () => false })
  await f.armed(...agents)
  type Chat = Awaited<ReturnType<typeof f.pi>>
  const event = (p: Packet, value: Packet) => f.link().send({ kind: 'event', sid: p.sid, event: value })
  const tool = (p: Packet, path: string) =>
    f.link().send({
      kind: 'agyTool',
      turn: p.turn,
      sid: p.sid,
      id: randomUUID(),
      tool: 'write_file',
      args: { path, content: '写入' }
    })
  // 发出消息并等到中心收到它，此时这一轮仍在执行。
  async function busy(chat: Chat, text: string) {
    const result = chat.prompt(text)
    result.catch(() => {})
    const find = () => f.of('prompt').find((p) => p.text.endsWith(text))
    await f.until(() => !!find())
    const packet = find()!
    return { result, packet, complete: (text: string) => event(packet, { type: 'complete', text }) }
  }
  async function once(chat: Chat, text: string) {
    const turn = await busy(chat, text)
    turn.complete('答 ' + text)
    assert.equal((await turn.result).content, '答 ' + text)
    return turn.packet
  }
  return Object.assign(f, { busy, once, event, tool })
}

test('不同项目的多个窗口同时执行，回复、工具和审批各归各的会话', { timeout: 20000 }, async (t) => {
  const f = await fixture(t)
  const [one, two, three] = await Promise.all([
    f.pi(),
    f.pi({ cwd: f.second.path }),
    f.pi({ cwd: f.second.path, launch: ['--mode', 'rpc', '--model', 'cursor/next'] })
  ])
  const a = await f.busy(one, '甲')
  const b = await f.busy(two, '乙')
  const c = await f.busy(three, '丙')
  assert.equal(new Set([a, b, c].map((x) => x.packet.sid)).size, 3)
  assert.deepEqual(
    f.work.snapshot().sessions.map((s) => [s.agent, s.model, s.project, s.status]),
    [
      ['pi', 'team/same', 'first', 'busy'],
      ['pi', 'team/same', 'second', 'busy'],
      ['cursor', 'next', 'second', 'busy']
    ]
  )
  assert.deepEqual(
    f.of('start').map((p) => p.workspace),
    [f.first.path, f.second.path, f.second.path]
  )
  // 侧栏停在第一个项目，另一个项目的审批也能直接处理。
  f.tool(a.packet, 'a.txt')
  f.tool(b.packet, 'b.txt')
  const asking = await f.until((s) => s.sessions.filter((x) => x.approval).length === 2)
  const [first, second] = asking.sessions
  await f.act({ type: 'approve', id: second.approval!.id, accept: true })
  await f.act({ type: 'approve', id: first.approval!.id, accept: false })
  await f.until(() => f.of('agyResult').length === 2)
  assert.equal(readFileSync(join(f.second.path, 'b.txt'), 'utf8'), '写入')
  assert.equal(existsSync(join(f.first.path, 'a.txt')), false)
  assert.equal(existsSync(join(f.first.path, 'b.txt')), false)
  c.complete('丙答')
  b.complete('乙答')
  a.complete('甲答')
  const replies = await Promise.all([a, b, c].map((x) => x.result))
  assert.deepEqual(
    replies.map((r) => r.content),
    ['甲答', '乙答', '丙答']
  )
})

test('停止、出错和关闭只影响对应的会话', { timeout: 20000 }, async (t) => {
  const f = await fixture(t)
  const chats = await Promise.all([f.pi(), f.pi(), f.pi(), f.pi()])
  const turns = []
  for (const [i, chat] of chats.entries()) turns.push(await f.busy(chat, '任务' + i))
  const { sessions } = f.work.snapshot()
  await f.act({ type: 'cancel', id: sessions[0].id })
  await f.until(() => f.of('cancel').length === 1)
  assert.equal(f.of('cancel')[0].sid, turns[0].packet.sid)
  turns[0].complete('')
  await turns[0].result
  f.event(turns[1].packet, { type: 'closed', text: '中心会话已超时。' })
  assert.equal((await turns[1].result).errorMessage, '中心会话已超时。')
  chats[2].socket.destroy()
  await f.until((s) => s.sessions.length === 2)
  turns[3].complete('完成')
  assert.equal((await turns[3].result).content, '完成')
  // 会话结束后窗口仍可继续，之前的问答会带到新会话。
  const again = await f.busy(chats[1], '重试')
  assert.notEqual(again.packet.sid, turns[1].packet.sid)
  again.complete('好')
  assert.equal((await again.result).content, '好')
  assert.equal(f.work.snapshot().sessions.length, 3)
})

test('达到上限时让出最久没有使用的空闲会话，全部忙碌时提示等待', { timeout: 20000 }, async (t) => {
  const f = await fixture(t, 2)
  const [one, two, three] = await Promise.all([f.pi(), f.pi(), f.pi()])
  await f.once(one, '一')
  await f.once(two, '二')
  await f.once(one, '一的追问')
  const third = await f.busy(three, '三')
  assert.deepEqual(
    f.of('stop').map((p) => p.sid),
    [f.of('start')[1].sid],
    '第二个窗口最久没有使用'
  )
  assert.equal(two.socket.destroyed, false)
  const fourth = await f.busy(one, '一继续')
  assert.match((await two.prompt('二等待')).errorMessage, /已达 2 个/)
  third.complete('完成')
  await third.result
  const resumed = await f.busy(two, '二重发')
  assert.match(resumed.packet.text, /答 二/, '让出的窗口再次发送时带上之前的问答')
  resumed.complete('好')
  fourth.complete('好')
  await Promise.all([resumed.result, fourth.result])
  assert.equal(f.work.snapshot().sessions.length, 2)
})

test('旧版中心仍逐个使用，新窗口接替空闲会话，忙碌时不抢占', { timeout: 20000 }, async (t) => {
  const f = await workstation(t, { agents: ['pi'], onPrompt: (p) => !p.text.endsWith('长任务') })
  await f.armed('pi')
  const [one, two] = await Promise.all([f.pi(), f.pi({ cwd: f.second.path })])
  await one.prompt('一')
  await two.prompt('二')
  assert.equal(f.work.snapshot().sessions.length, 1)
  const running = two.prompt('长任务')
  await f.until((s) => s.sessions[0]?.status === 'busy')
  assert.match((await one.prompt('三')).errorMessage, /另一个 Pi Chat/)
  const { sid } = f.of('prompt').at(-1)!
  f.link().send({ kind: 'event', sid, event: { type: 'complete', text: '完成' } })
  assert.equal((await running).content, '完成')
  // 读取目录时不能启动会话，先等目录读完。
  await one.prompt('四')
  one.socket.destroy()
  await f.until((s) => !s.sessions.length && !s.client.configuring)
  const held = f.hold()
  await f.act({ type: 'refresh' })
  const resume = await held
  const waiting = two.prompt('五')
  const started = f.of('start').length
  await wait(50)
  assert.equal(f.of('start').length, started)
  resume()
  assert.equal((await waiting).content, '合成响应')
})

test('切换项目和刷新目录都不打断任务，目录暂时读不到也保留会话', { timeout: 20000 }, async (t) => {
  const f = await fixture(t)
  const chat = await f.pi()
  const running = await f.busy(chat, '长任务')
  const { token } = f.route()
  await f.switchTo(f.second)
  await f.switchTo(null)
  await f.switchTo(f.second)
  f.failing.add('pi')
  await f.act({ type: 'refresh' })
  await f.until((s) => !s.client.configuring)
  f.failing.add('cursor')
  await f.act({ type: 'refresh' })
  await f.until((s) => !s.client.configuring && !!s.error)
  const s = f.work.snapshot()
  assert.equal(s.native.status, 'armed')
  assert.equal(s.sessions[0].status, 'busy')
  assert.equal(f.route().token, token)
  running.complete('完成')
  assert.equal((await running.result).content, '完成')
  await f.once(chat, '继续')
  assert.equal(f.of('start').length, 1)
  assert.equal(f.of('stop').length, 0)
})

test('升权不干扰忙碌窗口，只有目标项目下一轮重建执行环境', { timeout: 20000 }, async (t) => {
  const f = await fixture(t)
  const [one, two] = await Promise.all([f.pi(), f.pi({ cwd: f.second.path })])
  const a = await f.busy(one, '甲')
  const b = await f.busy(two, '乙')
  const { grantId } = f.work.snapshot().native
  const full = await f.act({ type: 'setFullAccess', fullAccess: true, grantId: grantId! })
  assert.equal(full.sessions.length, 2)
  assert.ok(full.sessions.every((s) => s.status === 'busy' && !s.fullAccess))
  assert.equal(full.sessions.find((s) => s.project === 'first')?.access, 'project')
  assert.equal(full.sessions.find((s) => s.project === 'second')?.access, 'ask')
  assert.equal(f.of('stop').length, 0)
  a.complete('原任务完成')
  assert.equal((await a.result).content, '原任务完成')
  b.complete('完成')
  await b.result
  await f.once(one, '重发')
  // 侧栏切到别的项目后，原项目的会话仍按它自己的权限执行。
  await f.switchTo(f.second)
  await f.once(one, '再问')
  assert.deepEqual(
    f.of('start').map((p) => p.fullAccess),
    [false, false, true]
  )
})

test(
  'Cursor 工具错误后原窗口重发与新窗口一样使用最新授权，旧审批不补执行',
  { timeout: 20000 },
  async (t) => {
    const f = await fixture(t)
    const launch = ['--mode', 'rpc', '--model', 'cursor/next']
    const same = await f.pi({ launch })
    const before = await f.busy(same, '旧权限')
    f.tool(before.packet, 'denied.txt')
    const state = await f.until((s) => !!s.sessions[0]?.approval)
    await f.act({ type: 'approve', id: state.sessions[0].approval!.id, accept: false })
    await f.until(() => f.of('agyResult').length === 1)
    f.event(before.packet, { type: 'closed', text: 'TOOL_RECEIPT_MISSING' })
    await before.result
    await f.act({ type: 'setFullAccess', fullAccess: true, grantId: f.work.snapshot().native.grantId! })
    for (const [window, path] of [
      [same, 'same.txt'],
      [await f.pi({ launch }), 'new.txt']
    ] as const) {
      const next = await f.busy(window, path)
      assert.notEqual(next.packet.sid, before.packet.sid)
      const id = randomUUID()
      f.link().send({
        kind: 'agyTool',
        id,
        sid: next.packet.sid,
        turn: next.packet.turn,
        tool: 'fs.write',
        args: { path, content: 'ok', sha256: null }
      })
      const done = await f.until(
        (s) => s.sessions.some((x) => x.approval) || f.of('agyResult').some((x) => x.id === id)
      )
      assert.ok(done.sessions.every((x) => !x.approval))
      assert.equal(readFileSync(join(f.first.path, path), 'utf8'), 'ok')
      next.complete('完成')
      await next.result
    }
    assert.deepEqual(
      f.of('start').map((x) => x.fullAccess),
      [false, true, true]
    )
    assert.equal(existsSync(join(f.first.path, 'denied.txt')), false)
  }
)

test('窗口按启动目录绑定项目，不在列表中或已移除的项目不能执行', { timeout: 20000 }, async (t) => {
  const f = await fixture(t)
  await f.switchTo(null)
  // 命令行启动的任务不要求侧栏打开对应项目。
  const one = await f.pi({ cwd: f.second.path })
  await f.once(one, '一')
  assert.equal(f.of('start')[0].workspace, f.second.path)
  const outside = await f.pi({ cwd: join(f.first.path, '..') })
  assert.match((await outside.prompt('外部')).errorMessage, /不是本机 Orca 中的项目/)
  f.list(f.first)
  assert.match((await one.prompt('二')).errorMessage, /已从 Orca 移除/)
  assert.deepEqual(f.work.snapshot().sessions, [])
  f.list(f.first, { ...f.second, id: 'renewed' })
  await f.once(one, '三')
  rmSync(f.second.path, { recursive: true, force: true, maxRetries: 3 })
  assert.match((await one.prompt('四')).errorMessage, /目录已变化/)
  assert.equal(f.of('prompt').length, 2)
})

test('核对项目期间关闭窗口，迟到的结果不能启动或发送', { timeout: 20000 }, async (t) => {
  const f = await fixture(t)
  const { projects } = f.services
  const hold = () => {
    const [checking, delay] = [gate(), gate()]
    f.services.projects = async () => {
      checking.resolve()
      await delay.promise
      return projects()
    }
    return { checking, delay }
  }
  const opening = hold()
  const one = await f.pi()
  one.prompt('一').catch(() => {})
  await opening.checking.promise
  one.socket.destroy()
  await wait(100)
  opening.delay.resolve()
  f.services.projects = projects
  const two = await f.pi()
  await f.once(two, '二')
  assert.equal(f.of('start').length, 1)
  const sending = hold()
  two.prompt('旧').catch(() => {})
  await sending.checking.promise
  two.socket.destroy()
  await f.until((s) => !s.sessions.length)
  sending.delay.resolve()
  f.services.projects = projects
  const three = await f.pi()
  await f.once(three, '三')
  assert.deepEqual(
    f.of('prompt').map((p) => p.text),
    ['二', '三']
  )
})
