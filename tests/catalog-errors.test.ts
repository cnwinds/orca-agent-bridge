import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { initialState } from '../src/protocol.ts'
import { serveConnection } from '../src/core/center.ts'
import { CenterClient } from '../src/core/client.ts'
import { RelaySession } from '../src/core/relay.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { CodexLoginRequired } from '../src/core/codex.ts'
import { AgentError } from '../src/agents/types.ts'
import { Diagnostics, Fault, fault, messages, sanitize, type Code } from '../src/core/diagnostics.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { RuntimeError } from '../src/core/runtime-io.ts'
import type { Link } from '../src/core/transport.ts'
import type { Usage } from '../src/core/usage.ts'

const diagnostics = () => new Diagnostics(new DiagnosticStore(undefined, sanitize))

test('中转区分会话数与授权，只转述匹配的上游关闭分类', async () => {
  const { client, link, clientLink, downstream, center } = fixture()
  const announce = (sessions: number, canRelay: boolean) =>
    downstream({ kind: 'nativeFeatures', version: 1, agents: ['codex'], sessions, canRelay })
  announce(1, true)
  assert.throws(() => client.forward('codex', () => {}), { code: 'SESSION_LIMIT' })
  announce(8, false)
  assert.throws(() => client.forward('codex', () => {}), { code: 'ACCESS_DENIED' })
  announce(8, true)
  for (const [matched, code] of [
    [true, 'SESSION_LIMIT'],
    [false, 'SESSION_LIMIT'],
    [true, 'ACCOUNT_TIMEOUT'],
    [true, 'PROFILE_CHANGED'],
    [true, 'TOOL_RECEIPT_MISSING'],
    [false, 'ACCOUNT_READ_FAILED']
  ] as const) {
    const row = cleanCatalog({ data: [{ model: 'test' }] }).data[0]
    const ref = center.begin('work', 'start').ref
    let start!: Packet, result!: Packet
    clientLink.send = (p) => {
      if ((p as Packet).kind === 'start') start = p as Packet
    }
    link.send = (p) => {
      result = p as Packet
    }
    const relay = new RelaySession(
      { id: 'relay-test', name: 'test', agent: 'codex', row, upstream: client },
      link,
      randomUUID(),
      undefined,
      () => true,
      () => {},
      center,
      center.begin('center', 'start', { agent: 'codex', fullAccess: false }, link.id, ref)
    )
    relay.start({ ref, workspace: '/sample' })
    assert.equal(start.ref, ref)
    downstream({
      kind: 'event',
      sid: start.sid,
      event: { type: 'closed', text: '上游原始私密内容' },
      diagnostic: { ref: matched ? ref : 'stale', code }
    })
    assert.doesNotMatch(JSON.stringify(result), /私密/)
    if (matched) {
      assert.ok(JSON.stringify(result).includes(messages[code]))
      assert.deepEqual(result.diagnostic, { ref, code })
    } else assert.equal(result.diagnostic, undefined)
    const logged = (await center.query({ ref }, [])).rows[0]
    assert.equal(logged.code, matched ? code : 'SESSION_FAILED')
    assert.equal(logged.fullAccess, false)
    assert.doesNotMatch(JSON.stringify(logged), /私密/)
  }
})
test('中转排队等额度时取消只答复一次，发送失败时结算已占用的额度，会话可继续', async () => {
  const { client, link, clientLink, downstream } = fixture()
  downstream({ kind: 'nativeFeatures', version: 1, agents: ['codex'], sessions: 8, canRelay: true })
  const sent: Packet[] = []
  const events: Packet[] = []
  let broken = false
  clientLink.send = (p) => {
    if (broken && (p as Packet).kind === 'prompt') throw Error('发送失败')
    sent.push(p as Packet)
  }
  link.send = (p) => void events.push((p as Packet).event as Packet)
  const finished: unknown[] = []
  let admit = ({ signal }: { signal: AbortSignal }): Promise<{ id?: number }> =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('已取消'))))
  const usage = {
    enabled: true,
    admit: (input: { signal: AbortSignal }) => admit(input),
    finish: (id: number, _device: string, result: string) => finished.push([id, result])
  } as unknown as Usage
  const relay = new RelaySession(
    {
      id: 'relay-test',
      name: 'test',
      agent: 'codex',
      row: cleanCatalog({ data: [{ model: 'test' }] }).data[0],
      upstream: client
    },
    link,
    randomUUID(),
    usage,
    () => true,
    () => {}
  )
  relay.start({ workspace: '/sample' })
  const { sid } = sent[0]
  downstream({ kind: 'event', sid, event: { type: 'ready', model: 'test', fullAccess: false } })
  relay.receive({ kind: 'prompt', text: '一' })
  relay.receive({ kind: 'cancel' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(
    events.map((e) => e.type),
    ['ready', 'complete']
  )
  admit = async () => ({ id: 7 })
  broken = true
  relay.receive({ kind: 'prompt', text: '二' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(events.at(-1)!.type, 'failure')
  assert.deepEqual(finished, [[7, 'failure']])
  broken = false
  relay.receive({ kind: 'prompt', text: '三' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sent.at(-1)!.text, '三')
  relay.stop()
})
type Packet = Record<string, unknown>
function fixture() {
  const center = diagnostics(),
    work = diagnostics()
  let upstream!: (p: unknown) => void, downstream!: (p: unknown) => void, close!: () => void
  const link: Link = {
    id: randomUUID(),
    name: 'test',
    access: { codex: '*' },
    send: (p) => downstream(p),
    onMessage: (f) => {
      upstream = f
    },
    onClose: (f) => {
      close = f
    },
    close: () => close()
  }
  const clientLink: Link = {
    ...link,
    send: (p) => upstream(p),
    onMessage: (f) => {
      downstream = f
    }
  }
  const client = new CenterClient({
    diagnostics: work,
    link: clientLink,
    state: initialState(),
    binary: '',
    changed() {}
  })
  return { center, work, link, client, clientLink, downstream }
}

test('中心目录错误只传对应请求的诊断码，工作机与中心记录同一首因', async () => {
  for (const [error, code] of [
    [new RuntimeError('本机细节不可外传'), 'CENTER_RUNTIME_FAILED'],
    [new CodexLoginRequired('本机细节不可外传'), 'AUTH_FAILED'],
    [fault('TIMEOUT'), 'CATALOG_TIMEOUT'],
    [fault('PROCESS_EXITED', { exit: 23 }), 'PROCESS_EXITED'],
    [fault('PROVIDER_DENIED'), 'PROVIDER_DENIED'],
    [fault('RATE_LIMIT'), 'RATE_LIMIT'],
    [fault('ACCOUNT_TIMEOUT', { stoppedBy: 'timeout' }), 'ACCOUNT_TIMEOUT'],
    [fault('ACCOUNT_READ_FAILED'), 'ACCOUNT_READ_FAILED'],
    [fault('ACCOUNT_INVALID'), 'ACCOUNT_INVALID'],
    [fault('PROFILE_READ_FAILED'), 'PROFILE_READ_FAILED'],
    [fault('QUOTA_UNKNOWN'), 'QUOTA_UNKNOWN'],
    [fault('CODEX_ACCOUNT_MISMATCH'), 'CODEX_ACCOUNT_MISMATCH'],
    [new AgentError('本机细节不可外传', 'CURSOR_COMMAND'), 'CURSOR_COMMAND'],
    [new AgentError('本机细节不可外传', 'TIMEOUT'), 'CATALOG_TIMEOUT'],
    [new AgentError('本机细节不可外传', 'UPDATE_INSTALL'), 'CATALOG_FAILED'],
    [Error('本机细节不可外传'), 'CATALOG_FAILED']
  ] as const) {
    const { center, work, link, client } = fixture()
    serveConnection(link, {
      binary: '',
      diagnostics: center,
      ensureCli: async () => {
        throw error
      }
    })
    await assert.rejects(client.nativeModels('codex'), (e) => {
      assert.ok(e instanceof Fault)
      assert.equal(e.code, code)
      assert.equal(e.message, messages[code])
      return true
    })
    const a = await center.query({}, []),
      b = await work.query({}, [])
    assert.equal(a.total, 1)
    assert.equal(b.total, 1)
    assert.equal(a.rows[0].ref, b.rows[0].ref)
    assert.equal(a.rows[0].code, code)
    assert.equal(b.rows[0].code, code)
    if (code === 'ACCOUNT_TIMEOUT') {
      assert.equal(a.rows[0].stoppedBy, 'timeout')
      assert.equal(b.rows[0].stoppedBy, 'timeout')
    }
    if (code === 'PROCESS_EXITED') assert.equal(a.rows[0].exit, 23)
    assert.doesNotMatch(JSON.stringify([a, b]), /不可外传/)
    link.close()
  }
})

test('Codex 启动文件缺失时中心记录系统错误，目录不传程序路径', async () => {
  const { center, client, link } = fixture()
  serveConnection(link, { binary: 'absent-command-' + randomUUID(), diagnostics: center })
  try {
    await assert.rejects(client.nativeModels('codex'), { code: 'PROCESS_START' })
    const page = await center.query({}, [])
    assert.equal(page.rows[0].systemCode, 'ENOENT')
    assert.match(page.rows[0].message, /ENOENT/)
    assert.doesNotMatch(JSON.stringify(page), /absent-command-/)
  } finally {
    link.close()
  }
})

test('过期编号、其他操作的诊断码和无效目录均不可伪造成登录失败，超时后允许重试', async (t) => {
  const { client, clientLink, downstream } = fixture()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  downstream({ kind: 'nativeFeatures', version: 1, agents: ['codex'], sessions: 8 })
  let request!: Packet
  clientLink.send = (p) => {
    request = p as Packet
  }
  const reject = (code: Code) =>
    assert.rejects(
      client.nativeModels('codex'),
      (e) => e instanceof Fault && e.code === code && !e.message.includes('私密')
    )
  let result = reject('CATALOG_TIMEOUT')
  t.mock.timers.tick(35001)
  await result
  const expired = request.ref
  for (const entry of ['stale', 'other', 'invalid']) {
    result = reject(entry === 'invalid' ? 'CATALOG_INVALID' : 'CATALOG_FAILED')
    downstream({
      kind: 'nativeModels',
      sid: request.sid,
      ...(entry === 'invalid'
        ? { catalog: {} }
        : {
            error: '私密原文',
            diagnostic: {
              ref: entry === 'stale' ? expired : request.ref,
              code: entry === 'stale' ? 'AUTH_FAILED' : 'UPDATE_INSTALL'
            }
          })
    })
    await result
  }
  const ok = client.nativeModels('codex')
  // 两次完整账号查询和一轮目录探测完成前，不应由工作机提前报超时。
  t.mock.timers.tick(24000)
  downstream({ kind: 'nativeModels', sid: request.sid, catalog: { data: [{ model: 'test' }] } })
  assert.equal((await ok).model, 'test')
})
