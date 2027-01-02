import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { codexCatalog, serveConnection, type Runtime } from '../src/core/center.ts'
import { CodexPool } from '../src/core/codex-pool.ts'
import { fault, messages } from '../src/core/diagnostics.ts'
import { Controller } from '../src/core/controller.ts'
import { Conversation } from '../src/core/conversation.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { piDirectory } from '../src/native/hosted.ts'
import { createPiServer } from '../src/native/pi-server.ts'
import type { NativeServer } from '../src/native/types.ts'
import type { Link } from '../src/core/transport.ts'
import { Usage } from '../src/core/usage.ts'
import { defaultUsage, type Device } from '../src/protocol.ts'
import type { Grant } from '../src/protocol.ts'

// 中心为每个进程新建工作目录。用 Node 的 --import 在进入主程序前处理模拟 RPC，
// 仅从测试目录读取模拟身份；不启动 Codex，也没有网络模型或实际命令执行器。
const server = String.raw`
import { createInterface } from 'node:readline'
import { appendFileSync, existsSync } from 'node:fs'
import { basename, join } from 'node:path'
const home = process.env.CODEX_HOME
const name = basename(home)
const id = existsSync(join(home, 'changed')) ? 'wrong' : name
let n = 0
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n')
for await (const line of createInterface({ input: process.stdin })) {
  const { id: rpc, method, params } = JSON.parse(line)
  if (rpc === undefined) continue
  const reply = result => send({ id: rpc, result })
  const threadId = 'thread-' + (name === 'login-a' ? '1' : '2')
  if (method === 'account/read') reply({ account: name === 'signed-out' ? null : { type: 'chatgpt', email: id + '@private.test' } })
  else if (method === 'account/rateLimits/read') reply({
    accountId:id,
    rateLimits:{limitId:'codex',primary:{usedPercent:existsSync(join(home,'low'))?90:10,
      windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+3000}}})
  else if (method === 'config/read') reply({ config: process.env.STANDARD ? {} : {
    model_provider: 'fake', model_providers: { fake: { base_url: 'http://127.0.0.1:12345/v1' } }
  } })
  else if (method === 'model/list') reply({ data: [
    { model: 'shared' }, { model: name === 'login-a' ? 'special-a' : 'special-b' }
  ] })
  else if (method === 'thread/start') {
    appendFileSync(join(home, 'calls'), 'start ' + params.model + '\n')
    reply({ thread: { id: threadId }, modelProvider: 'fake', model: params.model,
      runtimeWorkspaceRoots: [params.environments[0].cwd], sandbox: { type: 'readOnly', networkAccess: false },
      approvalsReviewer: 'user', approvalPolicy: 'on-request' })
  } else if (method === 'thread/resume') {
    appendFileSync(join(home, 'calls'), 'resume\n')
    reply({ thread: { id: threadId }, modelProvider: 'fake', model: params.model,
      runtimeWorkspaceRoots: [], sandbox: { type: 'readOnly', networkAccess: false },
      approvalsReviewer: 'user', approvalPolicy: 'on-request' })
  } else if (method === 'turn/start') {
    const turnId = String(++n)
    appendFileSync(join(home, 'calls'), 'turn ' + turnId + ' ' + params.input[0].text + '\n')
    reply({ turn: { id: turnId } })
    if (params.input[0].text.startsWith('compact-')) {
      const item = { type: 'contextCompaction', id: 'compact-private' }
      send({method:'item/started',params:{threadId,turnId,item}})
      if (params.input[0].text === 'compact-stuck') continue
      send({method:'item/completed',params:{threadId,turnId,item}})
    }
    for(let i=0;i<2;i++)send({method:'thread/tokenUsage/updated',params:{
      threadId,turnId,tokenUsage:{total:{totalTokens:n*120,inputTokens:n*80,outputTokens:n*40}}
    }})
    const limited = params.input[0].text === 'exhausted'
    const error = limited ? { codexErrorInfo: 'usageLimitExceeded', message: id + '@private.test' } : null
    const turn = { id: turnId, status: limited ? 'failed' : 'completed', error }
    send({ method: 'turn/completed', params: { threadId, turn } })
  } else if (method === 'turn/interrupt') {
    reply({})
    send({method:'turn/completed',params:{threadId,turn:{id:params.turnId,status:'interrupted'}}})
  } else reply({})
}
process.exit(0)
`

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-pool-test-'))
  const script = join(root, 'mock.mjs')
  writeFileSync(script, server)
  const lifetime = new AbortController()
  const links: Link[] = []
  t.after(async () => {
    for (const link of links) link.close()
    lifetime.abort()
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 })
  })
  const rows = ['login-a', 'login-b'].map((name, i) => {
    const home = join(root, name)
    mkdirSync(home)
    writeFileSync(join(home, 'calls'), '')
    return {
      id: randomUUID(),
      home,
      active: false,
      email: name + '@private.test',
      plan: 'private-plan',
      session: i ? 70 : 90,
      updatedAt: Date.now()
    }
  })
  const runtime: Runtime = {
    binary: process.execPath,
    lab: {
      env: { NODE_OPTIONS: '--import=' + pathToFileURL(script).href },
      endpoint: 'http://127.0.0.1:12345/v1'
    }
  }
  const pool = new CodexPool(
    async () => rows,
    (row, signal) => codexCatalog(runtime, signal, row),
    () => {},
    lifetime.signal
  )
  runtime.codexPool = pool
  await pool.refresh()
  const ids = pool.snapshot().accounts!.map((r) => r.id)
  pool.configure(await pool.validate(true, ids))
  const busy = () => pool.snapshot().accounts!.map((r) => r.busy)
  const calls = (index: number) =>
    readFileSync(join(rows[index].home, 'calls'), 'utf8').trim().split('\n')

  function device(codex: Grant = '*', deliver?: (packet: Record<string, unknown>) => void) {
    const out: any[] = []
    let receive!: (v: unknown) => void
    let end!: () => void
    const link: Link = {
      id: randomUUID(),
      name: '模拟工作机',
      access: { codex },
      send: (packet) => {
        out.push(packet)
        deliver?.(packet as Record<string, unknown>)
      },
      onMessage: (fn) => {
        receive = fn
      },
      onClose: (fn) => {
        end = fn
      },
      close: () => end()
    }
    links.push(link)
    serveConnection(link, runtime)
    let sid = randomUUID()
    async function ask(kind: string, fields = {}) {
      if (kind === 'start') sid = randomUUID()
      const index = out.length
      receive({ kind, sid, ...fields })
      const until = Date.now() + 10000
      while (out.length === index && Date.now() < until) await sleep(8)
      const reply = out[index]
      assert.equal(reply?.sid, sid, JSON.stringify(out))
      const wire = JSON.stringify(out)
      assert.doesNotMatch(
        wire,
        /private\.test|login-[ab]|private-plan|CODEX_HOME|bridge-pool-test-|email|weekly|busy|"session":/i
      )
      for (const key of [...ids, ...rows.map((r) => r.id)]) assert.ok(!wire.includes(key))
      return reply.event ?? reply
    }
    return {
      id: link.id,
      receive,
      out,
      models: async () =>
        (await ask('nativeModels')).catalog.data.map((r: { model: string }) => r.model),
      start: (model: string, options = {}) => ask('start', { model, workspace: '/project', ...options }),
      prompt: (text: string, model?: string) => ask('prompt', { text, model }),
      cancel: () => ask('cancel'),
      stop: () => receive({ kind: 'stop', sid }),
      close: link.close
    }
  }
  return { runtime, rows, device, busy, calls, root }
}

test('系统未登录时，区分账号读取失败、身份不符和确实未登录，恢复后可读取当前托管模型', async (t) => {
  const { runtime, rows, root } = await setup(t)
  const env = { ...runtime.lab!.env, CODEX_HOME: join(root, 'signed-out'), STANDARD: '1' }
  let unavailable: Error | undefined
  const center = new Controller(
    { binary: '', lab: { env, endpoint: '' } },
    {
      cli: {
        load: async () => undefined,
        save: async () => {},
        acquire: async (r) => ({ binary: process.execPath, version: r.version, source: 'system' })
      },
      readAccounts: async () => {
        if (unavailable) throw unavailable
        return rows
      },
      secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
      getPrefs: async () => ({}),
      save: async () => {},
      focus: async () => null,
      projects: async () => [],
      notify: () => {}
    }
  )
  t.after(() => center.shutdown())
  await center.init('')
  const address = '127.0.0.1'
  const server = createServer().listen(0, address)
  await once(server, 'listening')
  const bound = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  assert.ok(bound && typeof bound !== 'string')
  const started = await center.act({
    type: 'startHost',
    address,
    port: bound.port,
    name: '中心',
    autoStart: false
  })
  assert.equal(started.error, '')
  const read = { type: 'hostModels', agent: 'codex' } as const
  await center.act(read)
  const status = () => center.snapshot().cli?.items.find((r) => r.id === 'codex')?.status
  const until = Date.now() + 5000
  while (status() !== 'login' && Date.now() < until) await sleep(10)
  assert.equal(status(), 'login')
  unavailable = Error('private')
  const failed = await center.act(read)
  assert.match(failed.error, /无法读取本机 Orca/)
  assert.doesNotMatch(failed.error, /登录|private/)
  assert.equal(status(), 'ready')
  assert.equal(failed.host.catalog, undefined)
  unavailable = fault('ACCOUNT_TIMEOUT', { stoppedBy: 'timeout' })
  const timed = await center.act(read)
  assert.equal(timed.error, messages.ACCOUNT_TIMEOUT)
  const page = (await center.act({ type: 'diagnostics', query: { agent: 'codex' } })).diagnostics!
  assert.equal(page.rows[0].code, 'ACCOUNT_TIMEOUT')
  assert.equal(page.rows[0].stoppedBy, 'timeout')
  assert.equal(status(), 'ready')

  env.CODEX_HOME = rows[0].home
  const system = await center.act(read)
  assert.equal(system.error, '')
  assert.equal(system.host.catalog?.models[1].model, 'special-a')
  env.CODEX_HOME = join(root, 'signed-out')
  unavailable = undefined
  rows[1].active = true
  const email = rows[1].email
  rows[1].email = 'previous@private.test'
  const mismatch = await center.act(read)
  assert.match(mismatch.error, /无法确认中心选定/)
  assert.equal(mismatch.host.catalog, undefined)
  assert.equal(status(), 'ready')
  rows[1].email = email
  const result = await center.act(read)
  assert.equal(result.error, '')
  assert.deepEqual(
    result.host.catalog?.models.map((r) => r.model),
    ['shared', 'special-b']
  )
  assert.equal(status(), 'ready')
  assert.equal(result.host.codexPool.enabled, false)
  assert.doesNotMatch(JSON.stringify(result), /login-b@|bridge-pool-test-/)
  rows[1].session = 0
  const { host } = await center.act({ type: 'loadCodexAccounts' })
  await center.act({ type: 'setCodexPool', enabled: true, ids: [host.codexPool.accounts![1].id] })
  const limited = await center.act(read)
  assert.match(limited.error, /分配设置/)
  assert.equal(limited.host.catalog, undefined)
  assert.equal(status(), 'ready')
})

test('系统未登录时读取当前托管账号的模型，续聊只恢复同一目录的线程', async (t) => {
  const { runtime, rows, device, calls } = await setup(t)
  runtime.codexPool!.configure()
  rows[1].active = true
  rows[1].updatedAt = 0
  const work = device()
  assert.deepEqual(await work.models(), ['shared', 'special-b'])
  const { thread } = await work.start('shared', { chat: 1 })
  assert.ok(thread)
  assert.equal((await work.prompt('one')).type, 'complete')
  work.stop()
  assert.equal((await work.start('shared', { chat: 1, thread })).resumed, true)
  work.stop()
  rows[1].active = false
  rows[0].active = true
  assert.deepEqual(await work.models(), ['shared', 'special-a'])
  assert.equal((await work.start('shared', { chat: 1, thread })).resumed, false)
  assert.deepEqual(calls(1), ['start shared', 'turn 1 one', 'resume'])
  assert.deepEqual(calls(0), ['start shared'])
  work.stop()
})

test('压缩正常完成后仍能恢复同一条中心线程', async (t) => {
  const { runtime, rows, device, calls } = await setup(t)
  runtime.codexPool!.configure()
  rows[0].active = true
  const work = device()
  const { thread } = await work.start('special-a', { chat: 1 })
  assert.ok(thread)
  const turn = randomUUID()
  work.receive({ kind: 'prompt', sid: work.out.at(-1).sid, turn, text: 'compact-ok' })
  const until = Date.now() + 5000
  while (work.out.at(-1)?.event?.type !== 'complete' && Date.now() < until) await sleep(8)
  assert.equal(work.out.at(-1)?.event?.type, 'complete')
  assert.deepEqual(
    work.out.filter((p) => p.event?.type === 'compaction').map((p) => [p.turn, p.event.phase]),
    [
      [turn, 'started'],
      [turn, 'completed']
    ]
  )
  work.stop()
  assert.equal((await work.start('special-a', { chat: 1, thread })).resumed, true)
  assert.deepEqual(calls(0), ['start special-a', 'turn 1 compact-ok', 'resume'])
  work.stop()
})

test('压缩中取消只结束本轮，同一会话可继续，重新打开仍恢复原线程', async (t) => {
  const { runtime, rows, device, calls } = await setup(t)
  runtime.codexPool!.configure()
  rows[0].active = true
  const work = device()
  const { thread } = await work.start('special-a', { chat: 1 })
  assert.ok(thread)
  const notice = await work.prompt('compact-stuck')
  assert.equal(notice.notice, true)
  assert.match(notice.text, /压缩上下文/)
  const cancelled = await work.cancel()
  assert.equal(cancelled.type, 'failure')
  assert.match(cancelled.text, /取消/)
  assert.equal((await work.prompt('continue')).type, 'complete')
  const turns = ['start special-a', 'turn 1 compact-stuck', 'turn 2 continue']
  assert.deepEqual(calls(0), turns)
  work.stop()
  assert.equal((await work.start('special-a', { chat: 1, thread })).resumed, true)
  assert.deepEqual(calls(0), [...turns, 'resume'])
  work.stop()
})

test('默认托管登录支持直接启动，仍核对授权和实际身份，显式分配不借用当前登录', async (t) => {
  const { runtime, rows, device, calls } = await setup(t)
  const pool = runtime.codexPool!
  const [first] = pool.preferences.ids
  rows[1].active = true
  const work = device(['special-b'])
  pool.configure({ enabled: true, ids: [first] })
  assert.equal((await work.start('special-b')).type, 'closed')
  pool.configure()
  assert.equal((await work.start('shared')).type, 'closed')
  assert.equal((await work.start('special-b')).type, 'ready')
  work.stop()
  writeFileSync(join(rows[1].home, 'changed'), '')
  const failed = await work.start('special-b')
  assert.equal(failed.type, 'closed')
  assert.match(failed.text, /登录/)
  assert.deepEqual(calls(0), [''])
  assert.deepEqual(calls(1), ['start special-b'])
})

test('两台工作机共享调度，跨轮固定原进程和登录，停止与断线释放各自占用', async (t) => {
  const { device, busy, calls, rows } = await setup(t)
  const first = device(['shared', 'special-b'])
  const second = device()
  assert.deepEqual(await first.models(), ['shared', 'special-b'])
  assert.equal((await first.start('special-a')).type, 'closed')
  assert.deepEqual(busy(), [0, 0])
  assert.equal((await first.start('shared')).type, 'ready')
  assert.deepEqual(busy(), [1, 0])
  assert.equal((await second.start('shared')).type, 'ready')
  assert.deepEqual(busy(), [1, 1])
  assert.equal((await first.prompt('one')).type, 'complete')
  rows[0].session = 1
  assert.equal((await second.prompt('other')).type, 'complete')
  assert.equal((await first.prompt('two')).type, 'complete')
  assert.deepEqual(calls(0), ['start shared', 'turn 1 one', 'turn 2 two'])
  assert.deepEqual(calls(1), ['start shared', 'turn 1 other'])
  first.stop()
  assert.deepEqual(busy(), [0, 1])
  second.close()
  assert.deepEqual(busy(), [0, 0])
})

test('指定模型仅分配给支持它的登录，会话不跨账号切模型，启动时身份变化释放占用', async (t) => {
  const { device, busy, calls, rows } = await setup(t)
  const work = device()
  assert.equal((await work.start('special-b')).type, 'ready')
  assert.deepEqual(busy(), [0, 1])
  assert.equal((await work.prompt('invalid', 'special-a')).type, 'failure')
  assert.deepEqual(busy(), [0, 1])
  assert.equal((await work.prompt('valid', 'special-b')).type, 'complete')
  work.stop()
  assert.deepEqual(busy(), [0, 0])
  writeFileSync(join(rows[1].home, 'changed'), '')
  const failed = await work.start('special-b')
  assert.equal(failed.type, 'closed')
  assert.match(failed.text, /登录/)
  assert.deepEqual(busy(), [0, 0])
  assert.deepEqual(calls(1), ['start special-b', 'turn 1 valid'])
  assert.deepEqual(calls(0), [''])
  assert.equal((await work.start('shared')).type, 'ready')
  assert.deepEqual(busy(), [1, 0])
  work.stop()
  assert.deepEqual(busy(), [0, 0])
})

test('额度耗尽不重放本轮，其他工作机刷新目录和新建会话时跳过该账号', async (t) => {
  const { device, busy, calls } = await setup(t)
  const first = device()
  const second = device()
  assert.deepEqual(await second.models(), ['shared', 'special-a', 'special-b'])
  assert.equal((await first.start('shared')).type, 'ready')
  assert.equal((await first.prompt('exhausted')).type, 'failure')
  assert.deepEqual(busy(), [1, 0])
  first.stop()
  assert.deepEqual(await second.models(), ['shared', 'special-b'])
  assert.equal((await second.start('special-a')).type, 'closed')
  assert.equal((await second.start('shared')).type, 'ready')
  assert.deepEqual(busy(), [0, 1])
  assert.deepEqual(calls(0), ['start shared', 'turn 1 exhausted'])
  assert.deepEqual(calls(1), ['start shared'])
  second.stop()
  assert.deepEqual(busy(), [0, 0])
})

async function windowFixture(t: TestContext) {
  let pi: NativeServer
  t.after(() => pi?.close())
  const { device, busy, calls, root } = await setup(t)
  const project = join(root, 'project')
  mkdirSync(project)
  writeFileSync(join(project, 'exec-server'), 'process.stdin.resume()')
  let conversation: Conversation | undefined
  const work = device(['shared'], (packet) => {
    if (conversation?.view.id === packet.sid) conversation?.receive(packet)
  })
  const { catalog, find, resolve } = piDirectory(
    { codex: cleanCatalog({ data: [{ model: 'shared' }] }) },
    true
  )
  const frames: Record<string, any>[] = []
  pi = createPiServer(
    {
      extended: true,
      catalog,
      find,
      route: resolve,
      open(model, agent, thread) {
        conversation = new Conversation(
          {
            project: { name: '模拟项目', path: project },
            model,
            agent,
            chat: true,
            thread,
            fullAccess: false,
            event: (event) => pi.event(event),
            ended: (text) => pi.event({ type: 'lost', text })
          },
          {
            binary: process.execPath,
            send: work.receive,
            backlog: () => 0,
            changed() {},
            closed() {}
          }
        )
        conversation.start()
        return conversation.ready
      },
      async send(text, effort, model, extra) {
        conversation!.send(text, effort, model, undefined, extra)
      },
      stop() {
        conversation?.stop()
      },
      cancel() {
        conversation?.cancel()
      }
    },
    (frame) => frames.push(frame)
  )
  async function prompt(message: string) {
    frames.length = 0
    pi.receive({ type: 'prompt', message })
    const until = Date.now() + 10000
    while (!frames.some((f) => f.type === 'agent_end') && Date.now() < until) await sleep(8)
    return frames.find((f) => f.type === 'message_end' && f.message.role === 'assistant')?.message
  }
  return { pi, work, prompt, frames, busy, calls, view: () => conversation?.view }
}

test('中心压缩状态经工作机会话同步到 Pi，完成继续本轮，中止只收尾一次', async (t) => {
  const { pi, work, frames, view, prompt } = await windowFixture(t)
  assert.equal((await prompt('compact-ok'))?.stopReason, 'stop')
  const phases = () => frames.filter((f) => f.type.startsWith('compaction_'))
  assert.deepEqual(phases(), [
    { type: 'compaction_start' },
    { type: 'compaction_end', aborted: false, willRetry: false }
  ])
  assert.equal(view()?.compaction, undefined)
  assert.equal(
    frames.some((f) => f.type === 'tool_execution_end'),
    false
  )
  assert.doesNotMatch(JSON.stringify(work.out), /compact-private/)
  const task = prompt('compact-stuck')
  const until = Date.now() + 5000
  while (!phases().length && Date.now() < until) await sleep(8)
  assert.ok(view()?.compaction)
  assert.equal(view()?.compaction?.timeoutSeconds, undefined)
  pi.receive({ type: 'get_state', id: 'during' })
  assert.equal(frames.find((f) => f.id === 'during')?.data.isCompacting, true)
  pi.receive({ type: 'abort' })
  assert.equal((await task)?.stopReason, 'aborted')
  assert.equal(view()?.compaction, undefined)
  assert.deepEqual(phases(), [
    { type: 'compaction_start' },
    { type: 'compaction_end', aborted: true, willRetry: false }
  ])
})

test('同一 Pi 窗口遇限后只在下一次主动发送时重新分配，跨账号仅补历史，不恢复旧线程', async (t) => {
  const { work, prompt, frames, busy, calls } = await windowFixture(t)
  const failure = await prompt('exhausted')
  assert.equal(failure?.stopReason, 'error')
  assert.match(failure.errorMessage, /尝试换用其他可用账号/)
  assert.deepEqual(busy(), [0, 0])
  assert.deepEqual(calls(0), ['start shared', 'turn 1 exhausted'])
  assert.deepEqual(calls(1), [''])
  assert.equal((await prompt('继续'))?.stopReason, 'stop')
  assert.deepEqual(busy(), [0, 1])
  assert.match(JSON.stringify(frames), /已切换至其他可用账号/)
  assert.doesNotMatch(JSON.stringify(work.out), /private\.test|login-[ab]|limitedAccount|[a-f0-9]{64}/)
  assert.equal(calls(1)[0], 'start shared')
  assert.match(calls(1).join('\n'), /"user":"exhausted".*\n+Current message:\n继续$/)
  assert.equal((await prompt('再看一下'))?.stopReason, 'stop')
  assert.equal(calls(1).at(-1), 'turn 2 再看一下')
  assert.doesNotMatch(JSON.stringify(frames), /已切换/)
  assert.deepEqual(calls(0), ['start shared', 'turn 1 exhausted'])
})

test('暂停期后回来仍优先其他账号，原账号已恢复且无替代时不误报换号', async (t) => {
  const { device, calls } = await setup(t)
  const work = device()
  const { thread } = await work.start('shared', { chat: 1 })
  assert.equal((await work.prompt('exhausted')).reason, 'usageLimitExceeded')
  work.stop()
  const now = Date.now
  t.mock.method(Date, 'now', () => now() + 6 * 60_000)
  const next = await work.start('shared', { chat: 1, thread })
  assert.equal(next.accountChanged, true)
  assert.equal(next.resumed, false)
  assert.deepEqual(calls(1), ['start shared'])
  work.stop()
  const only = await work.start('special-a', { chat: 1, thread })
  assert.equal(only.type, 'ready')
  assert.equal(only.accountChanged, undefined)
  assert.deepEqual(calls(0), ['start shared', 'turn 1 exhausted', 'start special-a'])
})

test('额度中断后保留原模型与授权范围，没有候选时不改模型、不切换到默认登录', async (t) => {
  const { device, calls, busy } = await setup(t)
  const work = device(['special-a'])
  const { thread } = await work.start('special-a', { chat: 1 })
  assert.ok(thread)
  assert.equal((await work.prompt('exhausted')).reason, 'usageLimitExceeded')
  work.stop()
  const failed = await work.start('special-a', { chat: 1, thread })
  assert.equal(failed.type, 'closed')
  assert.match(failed.text, /所选模型当前不可用/)
  assert.equal((await work.start('shared', { chat: 1, thread })).type, 'closed')
  assert.deepEqual(busy(), [0, 0])
  assert.deepEqual(calls(1), [''])
})

test('低余额只拒绝本轮，其他登录可用，模型切换不重置设备日限，重复用量事件仅算一次', async (t) => {
  const { runtime, rows, device, calls } = await setup(t)
  const usage = (runtime.usage = new Usage())
  t.after(() => usage.close())
  usage.configure({ ...defaultUsage(), mode: 'smart' })
  writeFileSync(join(rows[0].home, 'low'), '')
  const w = device()
  usage.setLimit(w.id, { weight: 2, daily: 1, paused: false })
  assert.equal((await w.start('shared')).type, 'ready')
  assert.equal((await w.prompt('skip')).type, 'failure')
  assert.equal((await w.prompt('again')).type, 'failure')
  assert.deepEqual(calls(0), ['start shared'])
  w.stop()
  assert.equal((await w.start('shared')).type, 'ready')
  assert.equal((await w.prompt('yes')).type, 'complete')
  assert.match((await w.prompt('limit', 'special-b')).text, /今天/)
  assert.deepEqual(calls(1), ['start shared', 'turn 1 yes'])
  const d: Device = { id: w.id, online: true, name: '设备', access: {} }
  assert.equal(usage.view([d]).groups.length, 2)
  assert.equal(d.usage!.today.tokens, 120)
  assert.equal(d.usage!.today.turns, 1)
  assert.equal(d.usage!.today.blocked, 3)
  w.stop()
})
