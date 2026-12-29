import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { cp, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createPi } from '../src/agents/pi.ts'
import { TextSession } from '../src/agents/session.ts'
import { useCli } from '../src/cli/active.ts'
import { builtin, entryOf } from '../src/cli/packages.ts'
import { managedCli } from '../src/cli/probe.ts'
import { runtimeDirectory, verifyTree } from '../src/core/runtime.ts'
import type { CodexEvent } from '../src/core/api.ts'
import type { Counts, Meter } from '../src/core/meter.ts'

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
  meter?: Meter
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
    JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'one', defaultTools: ['read', 'bash'] })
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
