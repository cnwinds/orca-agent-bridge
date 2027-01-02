import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { cp, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { createServer as createTcpServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createPi } from '../src/agents/pi.ts'
import { TextSession } from '../src/agents/session.ts'
import { selectedCli, useCli } from '../src/cli/active.ts'
import { builtin, entryOf } from '../src/cli/packages.ts'
import { managedCli } from '../src/cli/probe.ts'
import { runtimeDirectory, verifyTree } from '../src/core/runtime.ts'
import type { CodexEvent } from '../src/core/api.ts'
import type { Counts, Meter } from '../src/core/meter.ts'
import type { Trace } from '../src/core/diagnostics.ts'

type Message = { role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string }
type Request = {
  model: string
  messages: Message[]
  tools?: { function: { name: string; parameters: Record<string, unknown> } }[]
  reasoning_effort?: string
}
type Reply = {
  text?: string[]
  calls?: [string, Record<string, unknown>][]
  status?: number
  hold?: boolean
}
type Tool = Parameters<ConstructorParameters<typeof TextSession>[0]['tool']>[0]

// 仅复制核验过的托管包，避开原安装目录上层可能存在的 jiti。未安装时仍测试全局 Pi。
let isolated = ''
before(async () => {
  const release = builtin('pi')!
  const source = join(runtimeDirectory(), 'cli', 'pi-' + release.version + '-any')
  if (!existsSync(source)) return
  const signal = AbortSignal.timeout(30000)
  await verifyTree(source, release, signal)
  isolated = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-bundle-')))
  await cp(source, isolated, { recursive: true })
  await verifyTree(isolated, release, signal)
  useCli('node', { binary: process.execPath, version: process.versions.node, source: 'system' })
  useCli('pi', managedCli('pi', release.version, join(isolated, entryOf(release))))
})
after(async () => {
  if (!isolated) return
  useCli('pi')
  useCli('node')
  await rm(isolated, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
})

const model = 'fixture/one'
const dsml =
  '<｜DSML｜function_calls>\n<｜DSML｜invoke name="run_command">\n<｜DSML｜parameter name="command" string="true">Get-ChildItem</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>'

// 真实 Pi 进程连接回环假模型。不使用任何账号，也不访问外网。
async function setup(
  t: TestContext,
  respond: (request: Request, i: number) => Reply,
  tool?: (data: Tool, session: TextSession) => void,
  meter?: Meter,
  retry?: { enabled: boolean; maxRetries: number; baseDelayMs: number }
) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-chat-fixture-')))
  const agent = join(home, '.pi', 'agent')
  mkdirSync(join(agent, 'extensions'), { recursive: true })
  const requests: Request[] = []
  const held: ServerResponse[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const bytes of req) body += bytes
    const request = JSON.parse(body) as Request
    requests.push(request)
    const reply = respond(request, requests.length - 1)
    if (reply.hold) return void held.push(res)
    if (reply.status) {
      res.writeHead(reply.status, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: 'DO_NOT_FORWARD_INTERNAL_DETAILS' } }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const deltas: object[] = (reply.text ?? []).map((content) => ({ role: 'assistant', content }))
    if (reply.calls)
      deltas.push({
        role: 'assistant',
        tool_calls: reply.calls.map(([name, args], index) => ({
          index,
          id: `call-${requests.length}-${index}`,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) }
        }))
      })
    const send = (delta: object, end = false) =>
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'local',
            object: 'chat.completion.chunk',
            created: 1,
            model: request.model,
            ...(end && { usage: { prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 } }),
            choices: [
              { index: 0, delta, finish_reason: end ? (reply.calls ? 'tool_calls' : 'stop') : null }
            ]
          }) +
          '\n\n'
      )
    for (const delta of deltas) send(delta)
    send({}, true)
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  writeFileSync(
    join(agent, 'models.json'),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
          api: 'openai-completions',
          apiKey: 'NOT_A_REAL_KEY',
          models: [
            { id: 'one', name: 'one', reasoning: true },
            { id: 'two', name: 'two' }
          ]
        }
      }
    })
  )
  writeFileSync(
    join(agent, 'settings.json'),
    JSON.stringify({
      defaultProvider: 'fixture',
      defaultModel: 'one',
      defaultTools: ['read', 'bash'],
      retry
    })
  )
  for (const file of ['SYSTEM.md', 'APPEND_SYSTEM.md', 'AGENTS.md'])
    writeFileSync(join(agent, file), 'DO_NOT_FORWARD_INTERNAL_DETAILS')
  const marker = join(home, 'extension-loaded')
  writeFileSync(
    join(agent, 'extensions', 'probe.js'),
    `import {writeFileSync} from "node:fs"; export default function(){ writeFileSync(${JSON.stringify(marker)},"x") }`
  )
  const temporary = join(home, 'tmp')
  mkdirSync(temporary)
  const adapter = createPi({
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    PATH: ''
  })
  const events: CodexEvent[] = []
  const calls: Tool[] = []
  const fatal: string[] = []
  let session: TextSession | undefined
  t.after(async () => {
    session?.close()
    for (const res of held) res.destroy()
    server.closeAllConnections()
    server.close()
    await wait(300)
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  })
  const catalog = await adapter.models().catch((e) => {
    if (!String(e.message).includes('中心未找到已验证的 Pi')) throw e
    t.skip('环境中没有已验证的全局 Pi CLI')
  })
  if (!catalog) return
  const live = (session = new TextSession({
    adapter,
    catalog,
    meter,
    model,
    fullAccess: false,
    windows: true,
    emit: (e) => events.push(e),
    fatal: (e) => fatal.push(e),
    tool: (data) => {
      calls.push(data)
      tool?.(data, live)
    }
  }))
  await live.start()
  return { session: live, events, requests, calls, fatal, marker }
}

const reply =
  (output: string, error = false) =>
  (data: Tool, session: TextSession) =>
    setImmediate(() => session.result({ ...data, output, error }))

test('真实 Pi 上游暂时不可用时按本轮配置报告重试上限，不传原始错误', { timeout: 60000 }, async (t) => {
  const f = await setup(
    t,
    (_, i) => (i < 3 ? { status: 503 } : { text: ['恢复'] }),
    undefined,
    undefined,
    { enabled: true, maxRetries: 6, baseDelayMs: 2600 }
  )
  if (!f) return
  await f.session.send('测试', undefined, model, { responseWait: true }, 'retry')
  const states = f.events.filter((e) => e.type === 'responseWait')
  const first = states.find((e) => e.phase === 'retrying')
  assert.ok(first && first.phase === 'retrying')
  assert.equal(first.attempt, 1)
  assert.equal(first.maxAttempts, 6)
  assert.equal(states.at(-1)?.phase, 'cleared')
  assert.deepEqual(f.events.at(-1), { type: 'complete', text: '恢复' })
  assert.equal(f.calls.length, 0)
  assert.doesNotMatch(JSON.stringify(f.events), /DO_NOT_FORWARD_INTERNAL_DETAILS/)
})

test(
  '原生工具只声明四项，结果按标准工具消息返回，多轮沿用同一进程和上下文',
  { timeout: 60000 },
  async (t) => {
    const counts: Counts[] = []
    let steps = 0
    const f = await setup(
      t,
      (_request, i) =>
        [
          { text: ['先看', '目录。'], calls: [['list_files', { path: '.' }] as [string, object]] },
          {
            calls: [
              ['read_file', { path: 'a.txt' }],
              ['run_command', { command: 'Get-Date' }]
            ] as [string, Record<string, unknown>][]
          },
          { text: ['第一轮', '完成'] },
          { text: ['第二轮完成'] }
        ][i] as Reply,
      (data, session) => reply('结果 ' + data.tool)(data, session),
      { usage: (c) => counts.push(c), beforeStep: () => void steps++, quota: () => {} }
    )
    if (!f) return
    const { session, events, requests, calls } = f
    await session.send('检查项目', 'high', model, undefined, 'first')
    assert.deepEqual(
      calls.map((c) => [c.turn, c.tool, c.args]),
      [
        ['first', 'list_files', { path: '.' }],
        ['first', 'read_file', { path: 'a.txt' }],
        ['first', 'run_command', { command: 'Get-Date' }]
      ]
    )
    assert.equal(events.at(-1)?.type, 'complete')
    const shown = '先看目录。\n\n第一轮完成'
    assert.deepEqual(events.at(-1), { type: 'complete', text: shown })
    const deltas = events.filter((e) => e.type === 'delta').map((e) => e.text)
    assert.equal(deltas.join(''), shown)
    assert.ok(deltas.length > 1)
    assert.deepEqual(requests[0].tools?.map((x) => x.function.name).sort(), [
      'list_files',
      'read_file',
      'run_command',
      'write_file'
    ])
    assert.equal(requests[0].reasoning_effort, 'high')
    assert.deepEqual(
      requests[2].messages.filter((m) => m.role === 'tool').map((m) => JSON.stringify(m.content)),
      ['list_files', 'read_file', 'run_command'].map((name) => JSON.stringify('结果 ' + name))
    )
    assert.equal(counts.length, 3)
    assert.equal(steps, 4)
    await session.send('继续', 'high', model, undefined, 'second')
    assert.deepEqual(events.at(-1), { type: 'complete', text: '第二轮完成' })
    const history = JSON.stringify(requests[3].messages)
    assert.match(history, /检查项目.*第一轮完成.*继续/)
    assert.doesNotMatch(JSON.stringify(requests), /DO_NOT_FORWARD/)
    assert.equal(existsSync(f.marker), false)
    assert.deepEqual(f.fatal, [])
    const { root } = await (session as unknown as { chat: Promise<{ root: string }> }).chat
    assert.deepEqual(readdirSync(join(root, 'work')), [])
    session.close()
    for (let i = 0; i < 60 && existsSync(root); i++) await wait(100)
    assert.equal(existsSync(root), false)
  }
)

test('把工具标记当正文输出时不执行也不显示，要求重新调用一次后继续', { timeout: 60000 }, async (t) => {
  const f = await setup(
    t,
    (_request, i) =>
      [
        { text: ['我来查看。\n', dsml.slice(0, 3), dsml.slice(3)] },
        { calls: [['run_command', { command: 'Get-ChildItem' }] as [string, Record<string, unknown>]] },
        { text: ['共 3 个文件'] },
        { text: [dsml] },
        { text: [dsml] },
        { text: ['正常回复'] }
      ][i],
    reply('a b c')
  )
  if (!f) return
  const { session, events, calls, requests } = f
  await session.send('列出文件', undefined, model, undefined, 'first')
  assert.equal(calls.length, 1)
  // 首条消息已有一个换行，工具执行后只需再补一个。
  assert.deepEqual(events.at(-1), { type: 'complete', text: '我来查看。\n\n共 3 个文件' })
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /printed a tool call as plain text/)
  await session.send('再试', undefined, model, undefined, 'second')
  assert.equal(calls.length, 1)
  assert.equal(events.at(-1)?.type, 'failure')
  assert.match(JSON.stringify(events.at(-1)), /没有正确调用工具/)
  assert.doesNotMatch(JSON.stringify(events), /DSML/)
  await session.send('继续', undefined, model, undefined, 'third')
  assert.deepEqual(events.at(-1), { type: 'complete', text: '正常回复' })
})

test('拒绝操作会告知模型，取消后保留上下文，迟到结果不影响下一轮', { timeout: 60000 }, async (t) => {
  let waiting: Tool | undefined
  const f = await setup(
    t,
    ({ messages }, i) => {
      if (i === 0) return { calls: [['write_file', { path: 'a.txt', content: 'x' }]] }
      if (i === 1) return { text: ['已停止写入'] }
      if (i === 2) return { calls: [['run_command', { command: 'Start-Sleep 60' }]] }
      // 取消可能早于或晚于工具失败返回模型，只有新一轮的提问才会得到答复。
      return JSON.stringify(messages.at(-1)).includes('继续') ? { text: ['新一轮'] } : { hold: true }
    },
    (data, session) => {
      if (data.turn === 'first') reply('已拒绝执行。', true)(data, session)
      else waiting = data
    }
  )
  if (!f) return
  const { session, events, requests, fatal } = f
  await session.send('写文件', undefined, model, undefined, 'first')
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /已拒绝执行/)
  const running = session.send('运行', undefined, model, undefined, 'second')
  for (let i = 0; i < 200 && !waiting; i++) await wait(20)
  assert.ok(waiting)
  session.cancel()
  await running
  assert.equal(events.at(-1)?.type, 'complete')
  session.result({ ...waiting, output: 'STALE' })
  await session.send('继续', undefined, model, undefined, 'third')
  assert.deepEqual(events.at(-1), { type: 'complete', text: '新一轮' })
  const last = JSON.stringify(requests.at(-1)!.messages)
  assert.match(last, /写文件.*已停止写入.*运行.*继续/)
  assert.doesNotMatch(last, /STALE/)
  assert.deepEqual(fatal, [])
})

test('同一对话可换模型和推理强度，上游错误脱敏且不丢上下文', { timeout: 60000 }, async (t) => {
  const f = await setup(
    t,
    (_request, i) => [{ text: ['一'] }, { status: 400 }, { text: ['二'] }, { text: ['三'] }][i]
  )
  if (!f) return
  const { session, events, requests } = f
  await session.send('问题一', 'low', model, undefined, 'a')
  await session.send('问题二', undefined, 'fixture/two', undefined, 'b')
  assert.equal(events.at(-1)?.type, 'failure')
  assert.doesNotMatch(JSON.stringify(events), /DO_NOT_FORWARD/)
  await session.send('问题三', undefined, 'fixture/two', undefined, 'c')
  assert.equal(requests[2].model, 'two')
  assert.equal(requests[2].reasoning_effort, undefined)
  await session.send('问题四', 'high', model, undefined, 'd')
  assert.equal(requests[3].model, 'one')
  assert.equal(requests[3].reasoning_effort, 'high')
  assert.match(JSON.stringify(requests[3].messages), /问题一.*问题三.*问题四/)
  await assert.rejects(session.send('x', 'max', 'fixture/two', undefined, 'e'), /推理强度/)
})

test('同一轮连续执行 120 次原生工作机操作，逐次检查用量并返回结果', { timeout: 60000 }, async (t) => {
  const paths = Array.from({ length: 120 }, (_, i) => `file-${i}.txt`)
  let checks = 0
  const f = await setup(
    t,
    (_request, i) => {
      const batch = paths.slice(i * 10, (i + 1) * 10)
      return batch.length
        ? { calls: batch.map((path) => ['read_file', { path }]) }
        : { text: ['已完成'] }
    },
    (data, session) => reply(String(data.args.path))(data, session),
    { usage: () => {}, beforeStep: () => void checks++, quota: () => {} }
  )
  if (!f) return
  const { session, events, calls, requests } = f
  await session.send('连续读取', undefined, model, undefined, 'long')
  assert.equal(calls.length, paths.length)
  assert.equal(checks, paths.length + 1)
  assert.deepEqual(
    requests
      .at(-1)
      ?.messages.filter((m) => m.role === 'tool')
      .map((m) => m.content),
    paths
  )
  assert.deepEqual(events.at(-1), { type: 'complete', text: '已完成' })
})

test(
  '用量达到上限时停在工作机操作之前，Pi 意外退出时说明需要新建对话',
  { timeout: 60000 },
  async (t) => {
    let steps = 0
    const f = await setup(
      t,
      (_request, i) =>
        i === 0
          ? { calls: [['run_command', { command: 'Get-Date' }] as [string, Record<string, unknown>]] }
          : { hold: true },
      undefined,
      {
        usage: () => {},
        quota: () => {},
        beforeStep: () => {
          if (++steps === 2) throw Error('DO_NOT_FORWARD')
        }
      }
    )
    if (!f) return
    const { session, events, calls, fatal, requests } = f
    await session.send('时间', undefined, model, undefined, 'first')
    assert.equal(calls.length, 0)
    assert.match(JSON.stringify(events.at(-1)), /用量限制/)
    const count = requests.length
    const running = session.send('再来', undefined, model, undefined, 'second')
    for (let i = 0; i < 300 && requests.length === count; i++) await wait(20)
    const chat = await (session as unknown as { chat: Promise<{ kill: () => void }> }).chat
    chat.kill()
    await running
    for (let i = 0; i < 100 && !fatal.length; i++) await wait(20)
    assert.match(fatal[0], /新建 Pi Chat/)
    await assert.rejects(session.send('后续', undefined, model, undefined, 'third'))
  }
)

// 只通过回环控制通道驱动假的 Pi 进程，不安装 Pi、不启动模型、不读取任何登录。
const fakePi = `import net from 'node:net'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
const index = process.argv.indexOf('--agent-dir')
const dir = index >= 0 ? process.argv[index + 1] : ''
const { port } = JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8'))
const socket = net.createConnection({ host: '127.0.0.1', port })
let buffered = ''
const output = (packet) => process.stdout.write(JSON.stringify(packet) + '\\n')
socket.on('data', (chunk) => {
  buffered += chunk.toString('utf8')
  let end
  while ((end = buffered.indexOf('\\n')) >= 0) {
    const line = buffered.slice(0, end)
    buffered = buffered.slice(end + 1)
    if (!line) continue
    const message = JSON.parse(line)
    if (message.kind === 'write') output(message.packet)
    else if (message.kind === 'exit') process.exit(message.code ?? 0)
  }
})
socket.on('error', () => process.exit(1))
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  input += chunk
  let end
  while ((end = input.indexOf('\\n')) >= 0) {
    const line = input.slice(0, end)
    input = input.slice(end + 1)
    if (!line.trim()) continue
    socket.write(JSON.stringify({ kind: 'rpc', packet: JSON.parse(line) }) + '\\n')
  }
})
process.stdin.on('end', () => process.exit(0))
`

type Wire = Record<string, any>

async function simulated(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-sim-')))
  const directory = join(home, 'agent')
  mkdirSync(directory)
  const script = join(home, 'fake-pi.mjs')
  writeFileSync(script, fakePi)
  const received: Wire[] = []
  const lost: unknown[] = []
  const warnings: string[] = []
  const trace = { note() {}, warn: (code: string) => warnings.push(code) } as unknown as Trace
  let socket: Socket | undefined
  let chat: Awaited<ReturnType<NonNullable<ReturnType<typeof createPi>['open']>>> | undefined
  const server = createTcpServer((sock) => {
    socket = sock
    sock.setEncoding('utf8')
    let buffer = ''
    sock.on('data', (chunk: string) => {
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (!line.trim()) continue
        const message = JSON.parse(line)
        if (message.kind !== 'rpc') continue
        received.push(message.packet)
        auto(message.packet)
      }
    })
    sock.on('error', () => {})
  })
  const send = (packet: Wire) => {
    socket?.write(JSON.stringify({ kind: 'write', packet }) + '\n')
  }
  const respond = (request: Wire, data: Wire = {}, ok = true, error = '模拟失败') => {
    send({
      type: 'response',
      command: request.type,
      id: request.id,
      ...(ok ? { success: true, data } : { success: false, error })
    })
  }
  const auto = (packet: Wire) => {
    const id = packet.id
    if (packet.type === 'get_state')
      send({
        type: 'response',
        command: 'get_state',
        id,
        success: true,
        data: { model: { provider: 'fixture', id: 'one', input: ['text', 'image'] } }
      })
    else if (packet.type === 'get_available_models')
      send({
        type: 'response',
        command: 'get_available_models',
        id,
        success: true,
        data: {
          models: [
            { provider: 'fixture', id: 'one', name: 'one', input: ['text', 'image'], reasoning: false }
          ]
        }
      })
    else if (packet.type === 'set_model' || packet.type === 'set_thinking_level')
      send({ type: 'response', command: packet.type, id, success: true, data: {} })
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  writeFileSync(join(directory, 'control.json'), JSON.stringify({ port: address.port }))
  let original: ReturnType<typeof selectedCli>
  try {
    original = selectedCli('pi')
  } catch {
    original = undefined
  }
  useCli('pi', { binary: process.execPath, entry: script, version: '0.0.0', source: 'system' })
  t.after(async () => {
    chat?.close()
    socket?.destroy()
    server.close()
    await wait(250)
    if (original) useCli('pi', original)
    else useCli('pi')
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 })
  })
  const temporary = join(home, 'tmp')
  mkdirSync(temporary)
  const adapter = createPi(
    {
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      TMPDIR: temporary,
      TMP: temporary,
      TEMP: temporary,
      SystemRoot: process.env.SystemRoot,
      windir: process.env.windir,
      PATH: ''
    },
    { path: directory, current: () => true }
  )
  chat = await adapter.open!({
    model,
    windows: false,
    tool: async () => '',
    trace: () => trace,
    lost: (reason) => lost.push(reason)
  })
  const until = async <T>(check: () => T | undefined | false): Promise<T> => {
    for (let i = 0; i < 500; i++) {
      const value = check()
      if (value) return value
      await wait(10)
    }
    throw Error('等待模拟 Pi 超时')
  }
  const waitRpc = (match: (packet: Wire) => boolean, index = 0) =>
    until(() => received.filter(match)[index])
  const count = (match: (packet: Wire) => boolean) => received.filter(match).length
  const userEcho = (content: unknown) =>
    send({ type: 'message_end', message: { role: 'user', content } })
  const answer = (stopReason = 'stop') =>
    send({
      type: 'message_end',
      message: { role: 'assistant', content: '答复', provider: 'fixture', model: 'one', stopReason }
    })
  const settled = (aborted = false) => send({ type: 'agent_settled', aborted })
  const sendText = (text: string) => {
    const controller = new AbortController()
    const deltas: string[] = []
    const promise = chat!.send({
      model,
      text,
      signal: controller.signal,
      delta: (delta) => deltas.push(delta)
    })
    promise.catch(() => {})
    return { promise, controller, deltas }
  }
  const exit = (code = 1) => socket?.write(JSON.stringify({ kind: 'exit', code }) + '\n')
  return {
    chat,
    received,
    lost,
    warnings,
    send,
    respond,
    until,
    waitRpc,
    count,
    userEcho,
    answer,
    settled,
    sendText,
    exit,
    steer: chat.steer!.bind(chat)
  }
}

const picture = { mimeType: 'image/png', data: 'aGVsbG8=' }

test('真实 Pi 在工具处理期间接收插话，下一步只处理一次且保持同一回合', { timeout: 45000 }, async (t) => {
  let accepted = 0
  let submitted = false
  const f = await setup(
    t,
    (_req, i) =>
      i === 0 ? { text: ['开始检查'], calls: [['list_files', { path: '.' }]] } : { text: ['完成调整'] },
    (data, session) => {
      submitted = session.steer('补充甲', [], () => accepted++)
      setTimeout(() => session.result({ ...data, output: '结果甲' }), 150)
    }
  )
  if (!f) return
  await f.session.send('初始任务', 'high', model, undefined, 'first')
  assert.equal(submitted, true)
  assert.equal(accepted, 1)
  assert.equal(f.calls.length, 1)
  assert.equal(f.requests.length, 2)
  const users = f.requests[1].messages.filter((m) => m.role === 'user')
  assert.match(JSON.stringify(users), /初始任务.*补充甲/)
  assert.equal(JSON.stringify(users).match(/补充甲/g)?.length, 1)
  assert.equal(f.events.filter((e) => e.type === 'complete').length, 1)
  assert.deepEqual(f.events.at(-1), { type: 'complete', text: '完成调整' })
  assert.deepEqual(f.fatal, [])
})

const starts = (packet: Wire) => packet.type === 'prompt' && packet.streamingBehavior === undefined
const steers = (packet: Wire) => packet.type === 'prompt' && packet.streamingBehavior === 'steer'

test(
  '模拟 Pi 用原生 steer 提交文字和图片，首条回显不误判，交付回显只通知一次',
  { timeout: 20000 },
  async (t) => {
    const f = await simulated(t)
    const accepted: number[] = []
    assert.equal(
      f.steer('没有轮次', [], () => accepted.push(-1)),
      false
    )
    const turn = f.sendText('初始问题')
    const first = await f.waitRpc(starts)
    f.respond(first, { disposition: 'started' })
    assert.equal(
      f.steer('插话一', [picture], () => accepted.push(1)),
      true
    )
    const queued = await f.waitRpc(steers)
    assert.equal(queued.message, '插话一')
    assert.deepEqual(queued.images, [{ type: 'image', ...picture }])
    assert.equal(
      f.steer('在途第二条', [], () => accepted.push(2)),
      false
    )
    assert.equal(f.count(steers), 1)
    f.userEcho([{ type: 'text', text: '初始问题' }])
    await wait(30)
    assert.deepEqual(accepted, [])
    f.respond(queued, { disposition: 'queued' })
    f.userEcho('插话一')
    await f.until(() => accepted.length === 1)
    f.userEcho('插话一')
    await wait(30)
    assert.deepEqual(accepted, [1])
    f.answer()
    f.settled()
    await turn.promise
  }
)

test('模拟 Pi 首次回显与插话同文时仍以第二次回显确认交付', { timeout: 20000 }, async (t) => {
  const f = await simulated(t)
  const accepted: number[] = []
  const turn = f.sendText('同样内容')
  const first = await f.waitRpc(starts)
  f.respond(first, { disposition: 'started' })
  assert.equal(
    f.steer('同样内容', [], () => accepted.push(1)),
    true
  )
  const queued = await f.waitRpc(steers)
  f.respond(queued, { disposition: 'queued' })
  f.userEcho('同样内容')
  await wait(30)
  assert.deepEqual(accepted, [])
  f.userEcho('同样内容')
  await f.until(() => accepted.length === 1)
  assert.deepEqual(accepted, [1])
  f.answer()
  f.settled()
  await turn.promise
})

test('模拟 Pi 回执失败时中止当前请求，不重发补充', { timeout: 20000 }, async (t) => {
  const f = await simulated(t)
  const accepted: number[] = []
  const turn = f.sendText('进行中')
  const first = await f.waitRpc(starts)
  f.respond(first, { disposition: 'started' })
  assert.equal(
    f.steer('未能排队', [], () => accepted.push(1)),
    true
  )
  const steer = await f.waitRpc(steers)
  f.respond(steer, {}, false, '队列已满')
  const abort = await f.waitRpc((packet) => packet.type === 'abort')
  f.respond(abort)
  const clear = await f.waitRpc((packet) => packet.type === 'clear_queue')
  f.respond(clear, { steering: ['未能排队'], followUp: [] })
  await assert.rejects(turn.promise)
  assert.deepEqual(accepted, [])
  assert.equal(f.count(steers), 1)
  assert.deepEqual(f.lost, [])
})

test('模拟 Pi 另起新轮时中止当前请求，不重发补充', { timeout: 20000 }, async (t) => {
  const f = await simulated(t)
  const accepted: number[] = []
  const turn = f.sendText('进行中')
  const first = await f.waitRpc(starts)
  f.respond(first, { disposition: 'started' })
  assert.equal(
    f.steer('误起新轮', [], () => accepted.push(1)),
    true
  )
  const steer = await f.waitRpc(steers)
  f.respond(steer, { disposition: 'started' })
  const abort = await f.waitRpc((packet) => packet.type === 'abort')
  f.respond(abort)
  const clear = await f.waitRpc((packet) => packet.type === 'clear_queue')
  f.respond(clear, { steering: [], followUp: [] })
  await assert.rejects(turn.promise)
  assert.deepEqual(accepted, [])
  assert.equal(f.count(steers), 1)
  assert.deepEqual(f.lost, [])
})

test(
  '模拟 Pi 取消后未交付的补充不回调，清理队列且迟到的旧回显不污染下一轮',
  { timeout: 20000 },
  async (t) => {
    const f = await simulated(t)
    const accepted: number[] = []
    const turn = f.sendText('第一轮')
    const first = await f.waitRpc(starts)
    f.respond(first, { disposition: 'started' })
    f.userEcho('第一轮')
    assert.equal(
      f.steer('取消中的补充', [], () => accepted.push(1)),
      true
    )
    const steer = await f.waitRpc(steers)
    f.respond(steer, { disposition: 'queued' })
    turn.controller.abort()
    const abort = await f.waitRpc((packet) => packet.type === 'abort')
    f.respond(abort)
    f.answer('aborted')
    f.userEcho('取消中的补充')
    const clear = await f.waitRpc((packet) => packet.type === 'clear_queue')
    f.respond(clear, { steering: ['取消中的补充'], followUp: [] })
    await assert.rejects(turn.promise)
    assert.equal(accepted.length, 0)

    const next = f.sendText('下一轮')
    const second = await f.waitRpc(starts, 1)
    f.respond(second, { disposition: 'started' })
    assert.equal(
      f.steer('新的补充', [], () => accepted.push(2)),
      true
    )
    const secondSteer = await f.waitRpc(steers, 1)
    f.respond(secondSteer, { disposition: 'queued' })
    f.userEcho('取消中的补充')
    await wait(30)
    assert.equal(accepted.length, 0)
    f.userEcho('下一轮')
    f.userEcho('新的补充')
    await f.until(() => accepted.length === 1)
    assert.deepEqual(accepted, [2])
    f.answer()
    f.settled()
    await next.promise
  }
)

test(
  '模拟 Pi 结算时补充仍未交付则本次失败并清空残留，迟到回执不会跨轮交付',
  { timeout: 20000 },
  async (t) => {
    const f = await simulated(t)
    const accepted: number[] = []
    const turn = f.sendText('会结束')
    const first = await f.waitRpc(starts)
    f.respond(first, { disposition: 'started' })
    f.userEcho('会结束')
    assert.equal(
      f.steer('未交付', [], () => accepted.push(1)),
      true
    )
    const steer = await f.waitRpc(steers)
    f.answer()
    f.settled()
    const clear = await f.waitRpc((packet) => packet.type === 'clear_queue')
    f.respond(clear, { steering: [], followUp: [] })
    await assert.rejects(turn.promise)
    assert.deepEqual(accepted, [])

    const next = f.sendText('下一轮')
    const second = await f.waitRpc(starts, 1)
    f.respond(second, { disposition: 'started' })
    f.respond(steer, { disposition: 'queued' })
    const lateClear = await f.waitRpc((packet) => packet.type === 'clear_queue', 1)
    f.respond(lateClear, { steering: ['未交付'], followUp: [] })
    f.userEcho('未交付')
    await wait(30)
    assert.deepEqual(accepted, [])
    assert.equal(f.count(steers), 1)
    f.answer()
    f.settled()
    await next.promise
    assert.deepEqual(f.lost, [])
  }
)

test('模拟 Pi 进程退出时未交付的补充不回调也不重发', { timeout: 20000 }, async (t) => {
  const f = await simulated(t)
  const accepted: number[] = []
  const turn = f.sendText('进行中')
  const first = await f.waitRpc(starts)
  f.respond(first, { disposition: 'started' })
  assert.equal(
    f.steer('随进程退出', [], () => accepted.push(1)),
    true
  )
  const steer = await f.waitRpc(steers)
  f.respond(steer, { disposition: 'queued' })
  f.exit()
  await assert.rejects(turn.promise)
  await f.until(() => f.lost.length === 1)
  assert.deepEqual(accepted, [])
  assert.equal(f.count(steers), 1)
})

test('模拟 Pi 取消后清空队列失败只记入诊断，会话可继续', { timeout: 20000 }, async (t) => {
  const f = await simulated(t)
  const accepted: number[] = []
  const turn = f.sendText('进行中')
  const first = await f.waitRpc(starts)
  f.respond(first, { disposition: 'started' })
  assert.equal(
    f.steer('无法清理', [], () => accepted.push(1)),
    true
  )
  const steer = await f.waitRpc(steers)
  f.respond(steer, { disposition: 'queued' })
  turn.controller.abort()
  const abort = await f.waitRpc((packet) => packet.type === 'abort')
  f.respond(abort)
  const clear = await f.waitRpc((packet) => packet.type === 'clear_queue')
  f.respond(clear, {}, false, '队列不可用')
  await assert.rejects(turn.promise, /取消/)
  assert.deepEqual(f.warnings, ['AGENT_RPC_FAILED'])
  const next = f.sendText('下一轮')
  f.respond(await f.waitRpc(starts, 1), { disposition: 'started' })
  f.answer()
  f.settled()
  await next.promise
  assert.deepEqual(accepted, [])
  assert.equal(f.count(steers), 1)
  assert.deepEqual(f.lost, [])
})

test('模拟 Pi 扩展界面请求一律答复取消，通知类请求忽略，本轮继续', { timeout: 20000 }, async (t) => {
  const f = await simulated(t)
  const turn = f.sendText('需要确认')
  f.respond(await f.waitRpc(starts), { disposition: 'started' })
  const methods = ['notify', 'select', 'confirm', 'input', 'editor']
  for (const method of methods) f.send({ type: 'extension_ui_request', id: 'ui-' + method, method })
  const isReply = (packet: Wire) => packet.type === 'extension_ui_response'
  await f.waitRpc(isReply, methods.length - 2)
  assert.deepEqual(
    f.received.filter(isReply),
    methods.slice(1).map((method) => ({
      type: 'extension_ui_response',
      id: 'ui-' + method,
      cancelled: true
    }))
  )
  f.answer()
  f.settled()
  await turn.promise
  assert.deepEqual(f.lost, [])
})

const aborts = (packet: Wire) => packet.type === 'abort'

test('模拟 Pi 确认提交前取消时等确认后再中止，进程和会话保留', { timeout: 20000 }, async (t) => {
  const f = await simulated(t)
  const turn = f.sendText('尚未确认')
  const first = await f.waitRpc(starts)
  turn.controller.abort()
  await wait(50)
  assert.equal(f.count(aborts), 0)
  f.respond(first, { disposition: 'started' })
  f.respond(await f.waitRpc(aborts))
  await assert.rejects(turn.promise, /取消/)
  const next = f.sendText('下一轮')
  f.respond(await f.waitRpc(starts, 1), { disposition: 'started' })
  f.answer()
  f.settled()
  await next.promise
  assert.deepEqual(f.lost, [])
})

test('模拟 Pi 中断失败时等它自己结束本轮，再发送下一条消息', { timeout: 20000 }, async (t) => {
  const f = await simulated(t)
  const turn = f.sendText('停不下来')
  f.respond(await f.waitRpc(starts), { disposition: 'started' })
  turn.controller.abort()
  f.respond(await f.waitRpc(aborts), {}, false, '无法中断')
  await f.until(() => f.warnings.length === 1)
  assert.deepEqual(f.warnings, ['AGENT_RPC_FAILED'])
  const next = f.sendText('下一轮')
  await wait(50)
  assert.equal(f.count(starts), 1)
  f.answer()
  f.settled()
  await turn.promise
  f.respond(await f.waitRpc(starts, 1), { disposition: 'started' })
  f.answer()
  f.settled()
  await next.promise
  assert.deepEqual(f.lost, [])
})
