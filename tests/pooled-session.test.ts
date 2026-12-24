import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { codexCatalog, serveConnection, type Runtime } from '../src/core/center.ts'
import { CodexPool } from '../src/core/codex-pool.ts'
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
  const threadId = 'thread'
  if (method === 'account/read') reply({ account: { type: 'chatgpt', email: id + '@private.test' } })
  else if (method === 'account/rateLimits/read') reply({
    accountId:id,
    rateLimits:{limitId:'codex',primary:{usedPercent:existsSync(join(home,'low'))?90:10,
      windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+3000}}})
  else if (method === 'config/read') reply({ config: {
    model_provider: 'fake', model_providers: { fake: { base_url: 'http://127.0.0.1:12345/v1' } }
  } })
  else if (method === 'model/list') reply({ data: [
    { model: 'shared' }, { model: name === 'login-a' ? 'special-a' : 'special-b' }
  ] })
  else if (method === 'thread/start') {
    appendFileSync(join(home, 'calls'), 'start ' + params.model + '\n')
    reply({ thread: { id: threadId }, modelProvider: 'fake', model: params.model,
      runtimeWorkspaceRoots: ['/project'], sandbox: { type: 'readOnly', networkAccess: false },
      approvalsReviewer: 'user', approvalPolicy: 'on-request' })
  } else if (method === 'turn/start') {
    const turnId = String(++n)
    appendFileSync(join(home, 'calls'), 'turn ' + turnId + ' ' + params.input[0].text + '\n')
    reply({ turn: { id: turnId } })
    for(let i=0;i<2;i++)send({method:'thread/tokenUsage/updated',params:{
      threadId,turnId,tokenUsage:{total:{totalTokens:n*120,inputTokens:n*80,outputTokens:n*40}}
    }})
    const limited = params.input[0].text === 'exhausted'
    const error = limited ? { codexErrorInfo: 'usageLimitExceeded', message: id + '@private.test' } : null
    const turn = { id: turnId, status: limited ? 'failed' : 'completed', error }
    send({ method: 'turn/completed', params: { threadId, turn } })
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

  function device(codex: Grant = '*') {
    const out: any[] = []
    let receive!: (v: unknown) => void
    let end!: () => void
    const link: Link = {
      id: randomUUID(),
      name: '模拟工作机',
      access: { codex },
      send: (packet) => {
        out.push(packet)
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
      models: async () =>
        (await ask('nativeModels')).catalog.data.map((r: { model: string }) => r.model),
      start: (model: string) => ask('start', { model, workspace: '/project' }),
      prompt: (text: string, model?: string) => ask('prompt', { text, model }),
      stop: () => receive({ kind: 'stop', sid }),
      close: link.close
    }
  }
  return { runtime, rows, device, busy, calls }
}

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
  assert.equal((await work.prompt('invalid', 'special-a')).type, 'closed')
  assert.deepEqual(busy(), [0, 0])
  writeFileSync(join(rows[1].home, 'changed'), '')
  const failed = await work.start('special-b')
  assert.equal(failed.type, 'closed')
  assert.match(failed.text, /登录/)
  assert.deepEqual(busy(), [0, 0])
  assert.deepEqual(calls(1), ['start special-b'])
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
