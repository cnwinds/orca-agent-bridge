import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, type TestContext } from 'node:test'
import { permissionDialogs } from '../src/native/permissions.ts'
import type { NativeWindow, WindowAccess } from '../src/native/types.ts'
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
  const f = await workstation(t, {
    agents: [agent],
    sessions: 4,
    chat: true,
    threads: agent === 'codex',
    onPrompt: () => false
  })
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
  const tool = (p: Packet, name: string, args: Packet) =>
    f.link().send({ kind: 'agyTool', sid: p.sid, turn: p.turn, id: randomUUID(), tool: name, args })
  const edit = (p: Packet, path = 'file.txt', content = '变更') =>
    tool(p, 'write_file', { path, content })
  // 只记录命令是否带沙箱，不执行命令。含 hold 的命令一直不结束。
  writeFileSync(
    join(f.first.path, 'exec-server'),
    `const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method, params } = JSON.parse(line)
      if (method === 'initialize') return send({ id, result: { sessionId: 'test' } })
      if (method !== 'process/start') return
      const sandboxType = params.sandbox === null ? 'none' : 'restricted'
      require('node:fs').appendFileSync('sandbox.log', sandboxType + ' ')
      const { processId } = params
      send({ id, result: { processId, sandboxType } })
      if (JSON.stringify(params.argv).includes('hold')) return
      send({ method: 'process/exited', params: { processId, exitCode: 0 } })
      send({ method: 'process/closed', params: { processId } })
    })`
  )
  const log = join(f.first.path, 'sandbox.log')
  const ran = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split(' ') : [])
  async function choose(c: Chat, card: Packet, value: string) {
    const from = c.frames.length
    respond(c, card.id, { value })
    const confirm = await dialog(c, 'confirm', from)
    respond(c, confirm.id, { confirmed: true })
    return confirm
  }
  async function menu(c: Chat, options: string[], value: string) {
    const from = c.frames.length
    const reply = c.prompt('/bridge-permissions')
    const card = await dialog(c, 'select', from)
    assert.deepEqual(card.options, options)
    if (value === '关闭' || value === '本会话完全访问') respond(c, card.id, { value })
    else await choose(c, card, value)
    return (await reply).content as string
  }
  return Object.assign(f, { chat, begin, edit, tool, ran, choose, menu })
}
const asked = (chat: Chat, from: number) =>
  chat.frames.slice(from).some((e) => e.type === 'extension_ui_request' && e.method === 'select')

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

  for (const [choice, access] of [
    ['本会话完全访问', 'session'],
    ['本项目完全访问', 'project']
  ] as const)
    test(agent + ' 选择' + choice + '后本轮立即生效', { timeout: 20000 }, async (t) => {
      const f = await start(t, agent)
      const { chat } = f
      const task = await f.begin(chat, '修改')
      const at = chat.frames.length
      f.edit(task.p, 'one.txt')
      const card = await dialog(chat, 'select', at)
      if (choice === '本会话完全访问') {
        assert.match(card.message, /修改项目外的文件/)
        assert.match(card.message, /只限当前会话/)
        assert.match(card.message, /关闭或断开后失效/)
        respond(chat, card.id, { value: choice })
      } else {
        const confirm = await f.choose(chat, card, choice)
        assert.match(confirm.message, /立即生效/)
      }
      await f.until(() => f.of('agyResult').length === 1)
      // 超过逐次审批预览上限的内容也能写入。
      f.edit(task.p, 'two.txt', '长'.repeat(5000))
      await f.until(() => f.of('agyResult').length === 2)
      f.tool(task.p, 'run_command', { command: 'echo test' })
      await f.until(() => f.of('agyResult').length === 3)
      assert.ok(
        f.of('agyResult').every((p) => p.error === false),
        JSON.stringify(f.of('agyResult'))
      )
      for (const name of ['one.txt', 'two.txt']) assert.ok(existsSync(join(f.first.path, name)), name)
      assert.deepEqual(f.ran(), ['none'], '命令应不带沙箱执行')
      assert.equal(chat.frames.slice(at).filter((e) => e.method === 'select').length, 1)
      assert.equal(
        chat.frames.slice(at).filter((e) => e.method === 'confirm').length,
        access === 'project' ? 1 : 0,
        '本会话授权不应再弹二次确认'
      )
      const [session] = f.work.snapshot().sessions
      assert.equal(session.approval, null)
      assert.equal(session.access, access)
      assert.equal(f.of('start').length, 1, '本轮不重启会话')
      assert.equal(f.stored()?.trust?.projects.length, access === 'project' ? 1 : 0)
      await task.finish()
      const next = await f.begin(chat, '继续')
      assert.equal(f.of('start').at(-1)!.fullAccess, true)
      await next.finish()
    })
}

for (const [choice, access] of [
  ['本会话完全访问', 'session'],
  ['本项目完全访问', 'project']
] as const)
  test(
    'Codex 选择' + choice + '后，等待确认的命令和后续命令都不带沙箱',
    { timeout: 20000 },
    async (t) => {
      const f = await start(t, 'codex')
      const { chat } = f
      const task = await f.begin(chat, '运行')
      const cwd = pathToFileURL(f.first.path).href
      let id = 0
      const exec = (method: string, params: Packet = {}) =>
        f.link().send({ kind: 'exec', sid: task.p.sid, request: { id: ++id, method, params } })
      const sandbox = {
        cwd,
        workspaceRoots: [cwd],
        windowsSandboxLevel: 'restricted-token',
        permissions: {
          type: 'managed',
          file_system: {
            type: 'restricted',
            entries: [{ access: 'read', path: { type: 'special', value: { kind: 'root' } } }]
          },
          network: 'restricted'
        }
      }
      const run = (box: unknown = sandbox) =>
        exec('process/start', { processId: 'p' + id, argv: ['ps', 'aux'], cwd, sandbox: box })
      const at = chat.frames.length
      exec('initialize')
      run()
      const card = await dialog(chat, 'select', at)
      if (choice === '本会话完全访问') {
        assert.match(card.message, /修改项目外的文件/)
        assert.match(card.message, /只限当前会话/)
        assert.match(card.message, /关闭或断开后失效/)
        respond(chat, card.id, { value: choice })
      } else {
        await f.choose(chat, card, choice)
      }
      await f.until(() => f.ran().length === 1)
      run()
      run(null)
      f.link().send({
        kind: 'event',
        sid: task.p.sid,
        event: { type: 'approval', id: 'center', command: 'ls', cwd: f.first.path, reason: '' }
      })
      await f.until(() => f.ran().length === 3 && f.of('approve').length === 1)
      assert.deepEqual(f.ran(), ['none', 'none', 'none'])
      assert.equal(f.of('approve')[0].accept, true)
      const path = 'note.txt'
      const after = '本轮写入'.repeat(1250)
      writeFileSync(join(f.first.path, path), 'old')
      f.link().send({
        kind: 'event',
        sid: task.p.sid,
        event: { type: 'edit', id: 'change', path, before: 'old', after }
      })
      await f.until(() => f.of('approve').length === 2)
      assert.equal(f.of('approve')[1].accept, true)
      assert.equal(readFileSync(join(f.first.path, path), 'utf8'), after)
      assert.equal(chat.frames.slice(at).filter((e) => e.method === 'select').length, 1)
      assert.equal(
        chat.frames.slice(at).filter((e) => e.method === 'confirm').length,
        access === 'project' ? 1 : 0,
        '本会话授权不应再弹二次确认'
      )
      const view = f.work.snapshot().sessions[0]
      assert.equal(view.approval, null)
      assert.equal(view.access, access)
      assert.equal(f.stored()?.trust?.projects?.length ?? 0, access === 'project' ? 1 : 0)
      await task.finish()
      // 中心的 Codex 会话与权限绑定，切换后新建并补上下文，不能说成恢复失败。
      const next = await f.begin(chat, '继续')
      assert.equal(f.of('start').at(-1)!.fullAccess, true)
      assert.match(next.p.context, /运行[^]*正常结束/)
      // 提示写在窗口一侧，中心先收到消息时窗口可能还没读到。
      const seen = () => JSON.stringify(chat.frames)
      await chat.until(() => seen().includes('已按新权限重新启动会话'))
      assert.match(seen(), /已按新权限重新启动会话，将从本机记录补充可用的上下文/)
      assert.doesNotMatch(seen(), /未能恢复原会话/)
      await next.finish()
    }
  )

test('两个窗口同时等待确认，先后选择本项目完全访问都能执行', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const other = await f.pi()
  const a = await f.begin(f.chat, '任务甲')
  const b = await f.begin(other, '任务乙')
  f.edit(a.p, 'a.txt')
  const first = await dialog(f.chat)
  f.edit(b.p, 'b.txt')
  const second = await dialog(other)
  await f.choose(f.chat, first, '本项目完全访问')
  await f.until(() => f.of('agyResult').length === 1)
  await f.choose(other, second, '本项目完全访问')
  await f.until(() => f.of('agyResult').length === 2)
  for (const name of ['a.txt', 'b.txt']) assert.ok(existsSync(join(f.first.path, name)), name)
  assert.ok(f.work.snapshot().sessions.every((s) => s.access === 'project'))
  assert.equal(f.stored()?.trust?.projects.length, 1)
  for (const task of [a, b]) await task.finish()
})

test('发送途中停止后，仍可在聊天里开启和撤销授权', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  await (await f.begin(chat, '第一条')).finish()
  const { projects } = f.services
  const hold = gate()
  const checking = gate()
  f.services.projects = async () => {
    checking.resolve()
    await hold.promise
    return projects()
  }
  const sending = chat.prompt('第二条')
  await checking.promise
  await chat.rpc('abort')
  f.services.projects = projects
  hold.resolve()
  assert.equal((await sending).stopReason, 'aborted')
  const ask = ['本会话完全访问', '本项目完全访问', '关闭']
  assert.match(await f.menu(chat, ask, '本项目完全访问'), /立即生效/)
  const full = ['撤销本项目完全访问', '关闭']
  assert.match(await f.menu(chat, full, '撤销本项目完全访问'), /已撤销本项目完全访问/)
  assert.deepEqual(f.stored()?.trust?.projects, [])
  assert.equal(f.of('prompt').length, 1)
})

test('撤销或回滚没有写入磁盘时，在侧栏提示重启前再处理', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const { save } = f.services
  const broken = async () => {
    throw Error('磁盘已满')
  }
  const ask = ['本会话完全访问', '本项目完全访问', '关闭']
  await f.menu(chat, ask, '本项目完全访问')
  f.services.save = broken
  await f.menu(chat, ['撤销本项目完全访问', '关闭'], '撤销本项目完全访问')
  await f.until((s) => /保存失败。重启前/.test(s.error))
  assert.equal(f.work.snapshot().native.fullAccess, false)
  assert.equal(f.stored()?.trust?.projects.length, 1)

  // 授权已写入磁盘，但期间操作被拒绝，回滚又没有写入。
  f.services.save = save
  await f.act({ type: 'refresh' })
  const task = await f.begin(chat, '修改')
  const hold = gate()
  const saving = gate()
  f.services.save = async (prefs) => {
    f.services.save = broken
    await save(prefs)
    saving.resolve()
    await hold.promise
  }
  f.edit(task.p)
  await f.choose(chat, await dialog(chat, 'select', chat.frames.length), '本项目完全访问')
  await saving.promise
  await f.act({ type: 'approve', id: f.work.snapshot().sessions[0].approval!.id, accept: false })
  hold.resolve()
  await f.until((s) => /保存失败。重启前/.test(s.error))
  assert.equal(f.work.snapshot().native.fullAccess, false)
  assert.equal(existsSync(join(f.first.path, 'file.txt')), false)
  f.services.save = save
  await task.finish()
})

test('本轮内撤销授权后恢复询问，不带沙箱的命令仍在运行时结束会话', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const task = await f.begin(chat, '修改')
  const { id } = f.work.snapshot().sessions[0]
  await f.act({ type: 'setSessionAccess', id, fullAccess: true })
  f.edit(task.p, 'one.txt')
  await f.until(() => f.of('agyResult').length === 1)
  assert.ok(existsSync(join(f.first.path, 'one.txt')))
  await f.act({ type: 'setSessionAccess', id, fullAccess: false })
  f.edit(task.p, 'two.txt')
  const card = await dialog(chat)
  assert.equal(existsSync(join(f.first.path, 'two.txt')), false)
  respond(chat, card.id, { value: '拒绝' })
  await f.until(() => f.of('agyResult').length === 2)
  assert.equal(f.of('agyResult')[1].error, true)
  await f.act({ type: 'setSessionAccess', id, fullAccess: true })
  f.tool(task.p, 'run_command', { command: 'hold' })
  await f.until(() => f.ran().length === 1)
  await f.act({ type: 'setSessionAccess', id, fullAccess: false })
  assert.match((await task.result).errorMessage, /执行权限已切换/)
  assert.deepEqual(f.work.snapshot().sessions, [])
  const next = await f.begin(chat, '再次发送')
  assert.equal(f.of('start').at(-1)!.fullAccess, false)
  await next.finish()
})

test(
  '项目授权只针对窗口自己的项目，同项目其他任务随即生效，重启后保留，可在聊天里撤销',
  { timeout: 30000 },
  async (t) => {
    const f = await start(t)
    const { chat } = f
    const same = await f.pi()
    const elsewhere = await f.pi({ cwd: f.second.path })
    // 侧栏停在另一个项目，不影响窗口授权自己的项目。
    await f.switchTo(f.second)
    const a = await f.begin(chat, '任务甲')
    const b = await f.begin(same, '任务乙')
    const c = await f.begin(elsewhere, '任务丙')
    f.edit(a.p, 'a.txt')
    await f.choose(chat, await dialog(chat), '本项目完全访问')
    await f.until(() => f.of('agyResult').length === 1)
    assert.deepEqual(
      f.stored()?.trust?.projects.map((p) => [p.id, p.path, p.providers]),
      [[f.first.id, f.first.path, ['pi']]]
    )
    assert.equal(f.work.snapshot().native.fullAccess, false)
    f.edit(b.p, 'b.txt')
    await f.until(() => f.of('agyResult').length === 2)
    assert.ok(existsSync(join(f.first.path, 'b.txt')))
    assert.ok(!asked(same, 0))
    f.edit(c.p, 'c.txt')
    respond(elsewhere, (await dialog(elsewhere)).id, { value: '拒绝' })
    await f.until(() => f.of('agyResult').length === 3)
    assert.equal(existsSync(join(f.second.path, 'c.txt')), false)
    for (const task of [a, b, c]) await task.finish()

    await f.restart()
    await f.armed('pi')
    const later = await f.pi()
    const other = await f.pi()
    const d = await f.begin(later, '重启后')
    assert.equal(f.of('start').at(-1)!.fullAccess, true)
    await d.finish()
    const e = await f.begin(other, '同项目任务')
    const text = await f.menu(later, ['撤销本项目完全访问', '关闭'], '撤销本项目完全访问')
    assert.match(text, /已撤销/)
    assert.match((await e.result).errorMessage, /执行权限已切换/)
    assert.deepEqual(f.stored()?.trust?.projects, [])
    const last = await f.begin(later, '撤销后')
    assert.equal(f.of('start').at(-1)!.fullAccess, false)
    await last.finish()
  }
)

test('项目授权保存失败或保存期间操作已被拒绝时，不执行也不留下授权', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const task = await f.begin(chat, '修改')
  const { save } = f.services
  let failures = 1
  f.services.save = async (prefs) => {
    if (failures-- > 0) throw Error('磁盘已满')
    return save(prefs)
  }
  f.edit(task.p)
  await f.choose(chat, await dialog(chat), '本项目完全访问')
  await chat.until(() => JSON.stringify(chat.frames).includes('未能确认操作'))
  const id = () => f.work.snapshot().sessions[0].approval!.id
  assert.equal(f.work.snapshot().sessions[0].access, 'ask')
  await f.act({ type: 'approve', id: id(), accept: false })
  await f.until(() => f.of('agyResult').length === 1)

  const hold = gate()
  const saving = gate()
  f.services.save = async (prefs) => {
    saving.resolve()
    await hold.promise
    return save(prefs)
  }
  const at = chat.frames.length
  f.edit(task.p, 'late.txt')
  await f.choose(chat, await dialog(chat, 'select', at), '本项目完全访问')
  await saving.promise
  await f.act({ type: 'approve', id: id(), accept: false })
  hold.resolve()
  await f.until(() => f.of('agyResult').length === 2 && !f.stored()?.trust?.projects.length)
  assert.ok(f.of('agyResult').every((p) => p.error === true))
  for (const name of ['file.txt', 'late.txt']) assert.ok(!existsSync(join(f.first.path, name)))
  assert.equal(f.work.snapshot().sessions[0].access, 'ask')
  f.services.save = save
  await task.finish()
})

test('会话授权不跨窗口，升权不影响同项目其他任务，撤权关闭执行器', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const other = await f.pi()
  const a = await f.begin(chat, '任务甲')
  const b = await f.begin(other, '任务乙')
  const at = chat.frames.length
  f.edit(a.p)
  const card = await dialog(chat, 'select', at)
  respond(other, card.id, { value: '允许本次' })
  await other.rpc('get_state')
  assert.ok(!existsSync(join(f.first.path, 'file.txt')))
  respond(chat, card.id, { value: '本会话完全访问' })
  const granted = await f.until(() => f.of('agyResult').length === 1)
  assert.equal(chat.frames.slice(at).filter((e) => e.method === 'confirm').length, 0)
  assert.ok(existsSync(join(f.first.path, 'file.txt')))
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

test('权限菜单由本机处理，可开启和撤销项目授权，管理端改动可被核对', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  assert.equal((await chat.rpc('get_commands')).data.commands[0].name, 'bridge-permissions')
  const ask = ['本会话完全访问', '本项目完全访问', '关闭']
  const full = ['撤销本项目完全访问', '关闭']
  // 伪造不在列表中的选项不能改变授权。
  const at = chat.frames.length
  const forged = chat.prompt('/bridge-permissions')
  respond(chat, (await dialog(chat, 'select', at)).id, { value: '撤销本项目完全访问' })
  assert.match((await forged).content, /已关闭权限管理/)
  assert.match(await f.menu(chat, ask, '关闭'), /逐次审批/)
  assert.equal(f.work.snapshot().native.fullAccess, false)
  assert.match(await f.menu(chat, ask, '本项目完全访问'), /已开启本项目完全访问，立即生效/)
  assert.equal(f.work.snapshot().native.fullAccess, true)
  assert.match(await f.menu(chat, full, '撤销本项目完全访问'), /已撤销本项目完全访问/)
  assert.equal(f.work.snapshot().native.fullAccess, false)
  // 已有会话授权时可以升级为项目授权。
  const before = chat.frames.length
  assert.match(await f.menu(chat, ask, '本会话完全访问'), /立即生效/)
  const menuCard = chat.frames.slice(before).find((e) => e.method === 'select')!
  assert.match(menuCard.message, /修改项目外的文件/)
  assert.match(menuCard.message, /只限当前会话/)
  assert.match(menuCard.message, /关闭或断开后失效/)
  assert.equal(chat.frames.slice(before).filter((e) => e.method === 'confirm').length, 0)
  const session = ['撤销本会话完全访问', '本项目完全访问', '关闭']
  assert.match(await f.menu(chat, session, '本项目完全访问'), /立即生效/)
  await f.act({ type: 'setFullAccess', fullAccess: false, grantId: f.work.snapshot().native.grantId! })
  assert.match(await f.menu(chat, ask, '关闭'), /逐次审批/)
  await f.act({ type: 'setFullAccess', fullAccess: true, grantId: f.work.snapshot().native.grantId! })
  assert.match(await f.menu(chat, full, '关闭'), /本项目完全访问/)
  assert.equal(f.of('prompt').length, 0)
  const task = await f.begin(chat, '首条任务')
  assert.equal(f.of('start').at(-1)!.fullAccess, true)
  assert.doesNotMatch(JSON.stringify(task.p), /bridge-permissions|完全访问|管理端/)
  await task.finish()
})

test('权限菜单打开期间从侧栏改权，关闭时报告当前策略', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const reply = chat.prompt('/bridge-permissions')
  const card = await dialog(chat)
  await f.act({ type: 'setFullAccess', fullAccess: true, grantId: f.work.snapshot().native.grantId! })
  respond(chat, card.id, { value: '关闭' })
  assert.match((await reply).content, /当前权限为本项目完全访问/)
  assert.equal(f.of('prompt').length, 0)
})

test(
  '执行中从管理端授权项目，当前审批仍由用户决定，本轮后续操作不再询问',
  { timeout: 20000 },
  async (t) => {
    const f = await start(t)
    const { chat } = f
    const a = await f.begin(chat, '操作')
    f.edit(a.p)
    const card = await dialog(chat)
    const id = f.work.snapshot().sessions[0].approval!.id
    await f.act({ type: 'setFullAccess', fullAccess: true, grantId: f.work.snapshot().native.grantId! })
    assert.equal(f.work.snapshot().sessions[0].approval!.id, id)
    const at = chat.frames.length
    respond(chat, card.id, { value: '拒绝' })
    await f.until(() => f.of('agyResult').length === 1)
    assert.equal(existsSync(join(f.first.path, 'file.txt')), false)
    f.edit(a.p, 'next.txt')
    await f.until(() => f.of('agyResult').length === 2)
    assert.ok(existsSync(join(f.first.path, 'next.txt')))
    assert.ok(!chat.frames.slice(at).some((e) => e.type === 'extension_ui_request'))
    await a.finish()
  }
)

test(
  '侧栏拒绝与聊天选择本会话并发时，迟到的升权不能执行，也不写入会话权限',
  { timeout: 20000 },
  async (t) => {
    const f = await start(t)
    const a = await f.begin(f.chat, '测试')
    const at = f.chat.frames.length
    f.edit(a.p)
    const card = await dialog(f.chat, 'select', at)
    const hold = gate()
    const checking = gate()
    const projects = f.services.projects
    f.services.projects = async () => {
      checking.resolve()
      await hold.promise
      return projects()
    }
    respond(f.chat, card.id, { value: '本会话完全访问' })
    await checking.promise
    const id = f.work.snapshot().sessions[0].approval!.id
    await f.act({ type: 'approve', id, accept: false })
    hold.resolve()
    f.services.projects = projects
    await f.until(() => f.of('agyResult').length === 1)
    assert.equal(f.work.snapshot().sessions[0].access, 'ask')
    assert.equal(f.of('agyResult')[0].error, true)
    assert.equal(existsSync(join(f.first.path, 'file.txt')), false)
    assert.equal(f.chat.frames.slice(at).filter((e) => e.method === 'confirm').length, 0)
    await a.finish()
  }
)

test('菜单授予和撤销会话权限只对原窗口有效', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const run = async (choice: string) => {
    const at = chat.frames.length
    const reply = chat.prompt('/bridge-permissions')
    const card = await dialog(chat, 'select', at)
    assert.ok(card.options.includes(choice))
    respond(chat, card.id, { value: choice })
    if (choice === '本会话完全访问') {
      const message = await reply
      assert.equal(chat.frames.slice(at).filter((e) => e.method === 'confirm').length, 0)
      return message
    }
    const confirm = await dialog(chat, 'confirm', at)
    respond(chat, confirm.id, { confirmed: true })
    return reply
  }
  assert.match((await run('本会话完全访问')).content, /立即生效/)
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

test('菜单选择本会话完全访问后取消，延迟完成的项目核对不得升权', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const at = chat.frames.length
  const reply = chat.prompt('/bridge-permissions')
  const card = await dialog(chat, 'select', at)
  const hold = gate()
  const checking = gate()
  const projects = f.services.projects
  f.services.projects = async () => {
    checking.resolve()
    await hold.promise
    return projects()
  }
  respond(chat, card.id, { value: '本会话完全访问' })
  await checking.promise
  await chat.rpc('abort')
  hold.resolve()
  f.services.projects = projects
  assert.equal((await reply).stopReason, 'aborted')
  await chat.rpc('get_state')
  assert.equal(f.work.snapshot().sessions[0].access, 'ask')
  assert.equal(f.of('prompt').length, 0)
  assert.equal(chat.frames.slice(at).filter((e) => e.method === 'confirm').length, 0)
})

test('工作机 90 秒超时拒绝后旧卡片失效，旧回执不能影响下一条审批', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const { chat } = f
  const task = await f.begin(chat, '工作')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.edit(task.p)
  const card = await dialog(chat)
  const hold = gate()
  const checking = gate()
  const projects = f.services.projects
  f.services.projects = async () => {
    checking.resolve()
    await hold.promise
    return projects()
  }
  respond(chat, card.id, { value: '本会话完全访问' })
  await checking.promise
  t.mock.timers.tick(90000)
  t.mock.timers.reset()
  hold.resolve()
  f.services.projects = projects
  await f.until(() => f.of('agyResult').length === 1)
  assert.equal(f.of('agyResult')[0].error, true)
  assert.equal(f.work.snapshot().sessions[0].access, 'ask')
  assert.equal(existsSync(join(f.first.path, 'file.txt')), false)
  const from = chat.frames.length
  f.edit(task.p, 'safe.txt')
  const next = await dialog(chat, 'select', from)
  respond(chat, card.id, { value: '本会话完全访问' })
  respond(chat, card.id, { confirmed: true })
  await chat.rpc('get_state')
  assert.equal(f.work.snapshot().sessions[0].access, 'ask')
  assert.ok(f.work.snapshot().sessions[0].approval)
  respond(chat, next.id, { value: '拒绝' })
  await f.until(() => f.of('agyResult').length === 2)
  assert.equal(f.work.snapshot().sessions[0].access, 'ask')
  assert.equal(existsSync(join(f.first.path, 'file.txt')), false)
  assert.equal(existsSync(join(f.first.path, 'safe.txt')), false)
  assert.equal(chat.frames.slice(from).filter((e) => e.method === 'confirm').length, 0)
  await task.finish()
})

test('敏感正文和过大的差异保留给本机管理端，不能批准遮盖的内容', { timeout: 20000 }, async (t) => {
  const f = await start(t)
  const a = await f.begin(f.chat, '测试')
  for (const [text, forged] of [
    ['password=PRIVATE_MARKER', '允许本次'],
    ['超'.repeat(2600), '本会话完全访问']
  ] as const) {
    const at = f.chat.frames.length
    f.edit(a.p, 'test.txt', text)
    const s = await f.until((s) => !!s.sessions[0]?.approval)
    await f.chat.rpc('get_state')
    const frames = f.chat.frames.slice(at)
    const card = frames.find((e) => e.method === 'select')!
    assert.deepEqual(card.options, ['在工作机核对', '拒绝'])
    assert.match(JSON.stringify(frames), /work approval/)
    assert.ok(!JSON.stringify(frames).includes(text))
    assert.ok(!card.message.includes('只限当前会话'), '敏感预览不提供会话授权')
    assert.ok(!frames.some((e) => e.method === 'confirm'))
    respond(f.chat, card.id, { value: forged })
    await f.chat.rpc('get_state')
    assert.equal(f.work.snapshot().sessions[0].approval?.id, s.sessions[0].approval!.id)
    assert.equal(f.work.snapshot().sessions[0].access, 'ask')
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

test('中转会话不提供授权选项，取消和伪造选项不能升权', async () => {
  const root = process.cwd()
  const make = (scope: WindowAccess['scope']) => {
    const writes: Packet[] = []
    const notices: string[] = []
    const calls: string[] = []
    const current: WindowAccess = {
      id: 's1',
      agent: 'pi',
      revision: 1,
      project: '项目',
      center: '中心',
      scope,
      fullAccess: false
    }
    const target: NativeWindow = {
      access: () => current,
      decide: async (id, allow, _grant, grantScope) => {
        calls.push('decide:' + id + ':' + allow + ':' + grantScope)
      },
      sessionAccess: async (_expected, enabled) => {
        calls.push('session:' + enabled)
      },
      projectAccess: async (_expected, enabled) => {
        calls.push('project:' + enabled)
      },
      open: async () => ({ model: '' }),
      send: async () => {},
      extended: true,
      cancel: () => {},
      stop: () => {}
    }
    const dialogs = permissionDialogs(
      target,
      (p) => writes.push(p),
      (t) => notices.push(t)
    )
    return { dialogs, writes, notices, calls }
  }
  const ask = { id: 'a1', command: 'echo hi', cwd: root, reason: '' }

  const approval = make('relay')
  approval.dialogs.approval(ask, root)
  const card = approval.writes[0]
  assert.equal(card.method, 'select')
  assert.deepEqual(card.options, ['允许本次', '拒绝'])
  assert.doesNotMatch(card.message, /只限当前会话/)
  approval.dialogs.receive({ id: card.id, value: '本会话完全访问' })
  assert.deepEqual(approval.calls, [])
  approval.dialogs.clear()

  const cancelled = make('ask')
  cancelled.dialogs.approval(ask, root)
  const cancelCard = cancelled.writes[0]
  assert.deepEqual(cancelCard.options, ['允许本次', '本会话完全访问', '本项目完全访问', '拒绝'])
  assert.match(cancelCard.message, /只限当前会话/)
  cancelled.dialogs.receive({ id: cancelCard.id, cancelled: true })
  assert.deepEqual(cancelled.calls, [])
  assert.match(cancelled.notices.at(-1) ?? '', /待审批/)
  cancelled.dialogs.clear()

  const menu = make('relay')
  let finished = ''
  menu.dialogs.manage((text) => (finished = text))
  const menuCard = menu.writes[0]
  assert.deepEqual(menuCard.options, ['关闭'])
  assert.doesNotMatch(menuCard.message, /只限当前会话/)
  menu.dialogs.receive({ id: menuCard.id, value: '本会话完全访问' })
  assert.deepEqual(menu.calls, [])
  assert.match(finished, /已关闭权限管理/)
  menu.dialogs.clear()
})
