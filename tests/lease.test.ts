import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { connect } from 'node:tls'
import { once } from 'node:events'
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { NativeLease } from '../src/native/lease.ts'
import { cleanCatalog } from '../src/core/models.ts'
import type { NativeEvent } from '../src/native/types.ts'
import { openPi } from './pi-fixture.ts'

const fiveMinutes = 300000
async function until(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return
    await wait(5)
  }
  assert.fail('等待连接状态变化超时')
}
const catalog = (...ids: string[]) => cleanCatalog({ data: ids.map((model) => ({ model })) })
type Window = { cwd: string; calls: string[]; event: (event: NativeEvent) => void }

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-lease-'))
  const path = join(dir, 'route.json')
  const route = () => JSON.parse(readFileSync(path, 'utf8'))
  const sockets: { destroy(): void }[] = []
  const windows: Window[] = []
  let closed = 0
  const saved: string[] = []
  const lease: NativeLease = new NativeLease(dir, {
    windows: { pi: catalog('team/one', 'team/two'), codex: catalog('gpt') },
    window: (cwd, event) => {
      const calls: string[] = []
      windows.push({ cwd, calls, event })
      return {
        extended: false,
        open: async (model, provider) => {
          if (!lease.offers(provider, model)) throw Error('中心未授权使用该模型。')
          calls.push('open ' + provider + ' ' + model)
          return { model }
        },
        send: async (text) => {
          calls.push('send ' + text)
          event({ type: 'complete', text: '完成 ' + cwd })
        },
        cancel: () => calls.push('cancel'),
        stop: () => calls.push('stop')
      }
    },
    closed: () => closed++,
    saved: (path) => saved.push(path)
  })
  t.after(() => {
    lease.close()
    for (const socket of sockets) socket.destroy()
    rmSync(dir, { recursive: true, force: true })
  })
  await lease.listen()
  async function open(launch?: string[], cwd?: string, agentDir?: string) {
    const chat = await openPi(route(), launch, cwd, agentDir)
    sockets.push(chat.socket)
    return chat
  }
  async function refused(line: (token: string) => string) {
    const { port, certificate, token } = route()
    const socket = connect({ port, ca: certificate, host: '127.0.0.1', rejectUnauthorized: true })
    sockets.push(socket)
    let reply = ''
    socket.on('data', (chunk) => (reply += chunk.toString()))
    socket.on('error', () => {})
    await once(socket, 'secureConnect')
    const end = once(socket, 'close')
    socket.write(line(token) + '\n')
    await end
    assert.equal(reply, '', '未授权的连接不能收到握手确认')
  }
  return { windows, closed: () => closed, saved, lease, path, route, open, refused }
}

test(
  '授权续期跨过首个五分钟，目录探测不启动会话，已打开的窗口不受影响',
  { timeout: 10000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
    const { windows, closed, lease, path, route, open } = await fixture(t)
    const initial = route()
    assert.deepEqual(initial.windows, ['pi'])
    const first = await open()
    await first.prompt('一')
    t.mock.timers.tick(fiveMinutes + 5000)
    assert.equal(route().token, initial.token)
    assert.ok(route().expires > Date.now() && route().expires <= Date.now() + fiveMinutes)
    const probe = await open(['--mode', 'rpc', '--no-session'])
    assert.equal((await probe.models()).length, 3)
    assert.equal((await probe.rpc('prompt', { message: '探测' })).success, false)
    assert.deepEqual(windows[1].calls, [])
    await first.prompt('二')
    assert.deepEqual(windows[0].calls, ['open pi team/one', 'send 一', 'send 二'])
    assert.equal(closed(), 0)
    lease.close()
    t.mock.timers.tick(fiveMinutes)
    assert.equal(closed(), 1)
    assert.equal(existsSync(path), false)
  }
)

test('多个窗口各自带启动目录并互相独立，关闭一个不影响其他窗口', { timeout: 10000 }, async (t) => {
  const { windows, closed, lease, open } = await fixture(t)
  const paths = ['甲', '乙 空格', '丙'].map((name) => join(tmpdir(), name))
  const chats = await Promise.all(paths.map((cwd) => open(undefined, cwd)))
  assert.deepEqual(windows.map((w) => w.cwd).sort(), [...paths].sort())
  const replies = await Promise.all(chats.map((chat) => chat.prompt('测试')))
  assert.deepEqual(
    replies.map((r) => r.content),
    paths.map((cwd) => '完成 ' + cwd)
  )
  const [first, second, third] = paths.map((cwd) => windows.find((w) => w.cwd === cwd)!)
  chats[0].socket.destroy()
  await until(() => first.calls.at(-1) === 'stop')
  second.event({ type: 'lost', text: '中心会话已超时。' })
  await chats[1].prompt('重新接入')
  await chats[2].prompt('继续')
  assert.deepEqual(second.calls.slice(2), ['open pi team/one', second.calls.at(-1)])
  assert.deepEqual(third.calls, ['open pi team/one', 'send 测试', 'send 继续'])
  lease.close()
  await until(() => chats[1].socket.destroyed && chats[2].socket.destroyed)
  assert.ok([second, third].every((w) => w.calls.at(-1) === 'stop'))
  assert.equal(closed(), 1)
})

test('命令行可用服务和模型 ID 指定模型，未开放的模型给出查询方法', { timeout: 10000 }, async (t) => {
  const { windows, open } = await fixture(t)
  const model = (name: string) => ['--mode', 'rpc', '--model', name]
  for (const [name, expected] of [
    ['codex/gpt', 'open codex gpt'],
    ['team/two', 'open pi team/two'],
    ['pi/team/two', 'open pi team/two']
  ]) {
    const chat = await open(model(name))
    await chat.prompt('测试')
    assert.equal(windows.at(-1)!.calls[0], expected)
  }
  const missing = await open(model('codex/other'))
  const state = await missing.rpc('get_state')
  assert.equal(state.success, false)
  assert.match(state.error, /orca agent models --agent pi/)
  assert.deepEqual(windows.at(-1)!.calls, [])
})

test('更换目录不影响打开的窗口，已撤回的模型不能再使用', { timeout: 10000 }, async (t) => {
  const { windows, lease, open, route } = await fixture(t)
  const { token } = route()
  const chat = await open()
  lease.update({ codex: catalog('gpt') })
  assert.match((await chat.prompt('一')).errorMessage, /未授权使用该模型/)
  assert.deepEqual(windows[0].calls, [])
  assert.equal(lease.offers('pi', 'team/one'), false)
  await chat.select('🔗 Codex · gpt')
  await chat.prompt('二')
  assert.equal((await (await open()).models()).length, 1)
  assert.equal(route().token, token)
  // 有会话时，暂时读不到的目录沿用上一次的结果。
  lease.update({ pi: catalog('team/one') }, ['pi', 'codex', 'cursor'])
  assert.deepEqual(lease.providers.sort(), ['codex', 'pi'])
  assert.equal(lease.offers('pi', 'team/two'), false)
})

test('新实例接管后，旧实例只停止续期，已打开的窗口继续使用', { timeout: 10000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  const next = { token: '新的实例' }
  const { path, route, closed, lease, open } = await fixture(t)
  const chat = await open()
  await chat.prompt('一')
  writeFileSync(path, JSON.stringify(next))
  t.mock.timers.tick(fiveMinutes)
  assert.equal(closed(), 0)
  assert.equal((await chat.prompt('二')).stopReason, 'stop')
  lease.close()
  assert.deepEqual(route(), next)
})

test('中心都不可用时只拒绝新窗口，已打开的窗口等中心恢复后继续', { timeout: 10000 }, async (t) => {
  const { lease, open, route, windows } = await fixture(t)
  const center = (windows: Record<string, ReturnType<typeof catalog>>) => [
    { source: 'a'.repeat(24), windows, name: '中心', chat: true }
  ]
  lease.updateCenters(center({ pi: catalog('team/one') }))
  const { token } = route()
  const chat = await open()
  await chat.prompt('一')
  lease.updateCenters([])
  assert.deepEqual(route().windows, [])
  assert.equal(chat.socket.destroyed, false)
  lease.updateCenters(center({ pi: catalog('team/one') }))
  assert.deepEqual(route().windows, ['pi'])
  assert.equal(route().token, token)
  await chat.prompt('二')
  assert.deepEqual(windows[0].calls, ['open pi team/one', 'send 一', 'send 二'])
})

test('已打开的窗口收到无法识别的数据时只忽略这一条', { timeout: 10000 }, async (t) => {
  const { open } = await fixture(t)
  const chat = await open()
  chat.socket.write('{坏数据\n[]\n')
  assert.equal((await chat.prompt('继续')).stopReason, 'stop')
})

test('只在启动器给出的本机目录保存记录，相对路径和网络路径不保存', { timeout: 10000 }, async (t) => {
  const { open, saved } = await fixture(t)
  const agentDir = mkdtempSync(join(tmpdir(), 'bridge-agent-'))
  t.after(() => rmSync(agentDir, { recursive: true, force: true }))
  for (const dir of [
    undefined,
    'relative/agent',
    '\\\\server\\share\\agent',
    '//server/share/agent',
    agentDir
  ]) {
    const chat = await open(undefined, undefined, dir)
    await chat.prompt('一')
    chat.socket.destroy()
  }
  assert.equal(saved.length, 1)
  assert.ok(saved[0].startsWith(join(agentDir, 'sessions')))
})

test('握手只接受 Pi 启动信息和正确令牌', { timeout: 10000 }, async (t) => {
  const { refused, open, windows } = await fixture(t)
  const launch = JSON.stringify({ args: [], cwd: tmpdir() })
  for (const line of [
    (token: string) => token,
    (token: string) => 'agy ' + token,
    (token: string) => 'catalog ' + token,
    (token: string) => 'cursor ' + launch + ' ' + token,
    (token: string) => 'pi {} ' + token,
    (token: string) => 'pi [] ' + token,
    (token: string) => 'pi null ' + token,
    (token: string) => 'pi {"args":[1],"cwd":"C:/x"} ' + token,
    (token: string) => 'pi {"args":[]} ' + token,
    (token: string) => 'pi ' + launch + token,
    (token: string) => 'pi ' + launch + ' ' + 'x'.repeat(token.length)
  ])
    await refused(line)
  assert.equal(windows.length, 0)
  await (await open()).prompt('一')
  assert.equal(windows[0].calls.length, 2)
})
