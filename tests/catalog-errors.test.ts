import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { initialState } from '../src/protocol.ts'
import { serveConnection } from '../src/core/center.ts'
import { CenterClient } from '../src/core/client.ts'
import { RelaySession } from '../src/core/relay.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { CodexLoginRequired } from '../src/core/codex.ts'
import { Diagnostics, Fault, fault, messages, sanitize, type Code } from '../src/core/diagnostics.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { RuntimeError } from '../src/core/runtime-io.ts'
import type { Link } from '../src/core/transport.ts'

const diagnostics = () => new Diagnostics(new DiagnosticStore(undefined, sanitize))

test('中转区分会话数与授权，只转述匹配的上游关闭分类', () => {
  const { client, link, clientLink, downstream, center } = fixture()
  const announce = (sessions: number, canRelay: boolean) =>
    downstream({ kind: 'nativeFeatures', version: 1, agents: ['codex'], sessions, canRelay })
  announce(1, true)
  assert.throws(() => client.forward('codex', () => {}), { code: 'SESSION_LIMIT' })
  announce(8, false)
  assert.throws(() => client.forward('codex', () => {}), { code: 'ACCESS_DENIED' })
  announce(8, true)
  for (const matched of [true, false]) {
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
      () => {}
    )
    relay.start({ ref, workspace: '/sample' })
    assert.equal(start.ref, ref)
    downstream({
      kind: 'event',
      sid: start.sid,
      event: { type: 'closed', text: '上游原始私密内容' },
      diagnostic: { ref: matched ? ref : 'stale', code: 'SESSION_LIMIT' }
    })
    assert.doesNotMatch(JSON.stringify(result), /私密/)
    if (matched) {
      assert.match(JSON.stringify(result), /上限/)
      assert.deepEqual(result.diagnostic, { ref, code: 'SESSION_LIMIT' })
    } else assert.equal(result.diagnostic, undefined)
  }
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
    if (code === 'PROCESS_EXITED') assert.equal(a.rows[0].exit, 23)
    assert.doesNotMatch(JSON.stringify([a, b]), /不可外传/)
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
  t.mock.timers.tick(10501)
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
  downstream({ kind: 'nativeModels', sid: request.sid, catalog: { data: [{ model: 'test' }] } })
  assert.equal((await ok).model, 'test')
})
