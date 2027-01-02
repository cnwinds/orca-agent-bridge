import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { serveConnection } from '../src/core/center.ts'
import { Conversation } from '../src/core/conversation.ts'
import { cleanCatalog } from '../src/core/models.ts'
import type { Link } from '../src/core/transport.ts'
import type { Host, Input } from '../src/agents/process-chat.ts'
import { HookedChat } from '../src/agents/hooked/chat.ts'
import { HookChannel } from '../src/agents/hooked/channel.ts'
import { cursorEvents } from '../src/agents/hooked/cursor-events.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { processError } from '../src/core/runtime-diagnostic.ts'
import { diagnosticSummary } from '../src/core/diagnostic-copy.ts'
import { Diagnostics, deviceKey, sanitize, validRef, type Code } from '../src/core/diagnostics.ts'
import { deviceUpdates } from '../src/update/device.ts'
import { UpdateClient } from '../src/update/channel.ts'
import type { Diagnostic, UpdateState } from '../src/protocol.ts'

const marker = 'never-print-private'
test('运行环境诊断摘要只包含已知步骤、退出码和安全字段', async () => {
  const d = local()
  const failure = processError('version', { code: 0xc0000135, stderr: marker })
  d.begin('work', 'runtime', { agent: 'codex' }).fail('RUNTIME_FAILED', failure.details)
  d.begin('work', 'runtime', { agent: 'codex' }).fail('RUNTIME_FAILED', {
    runtimeStep: marker,
    runtimeReason: marker,
    systemCode: marker,
    signal: marker,
    windowsBuild: -100,
    exit: NaN
  })
  const page = await d.query({}, [])
  assert.equal(page.total, 2)
  const summary = await diagnosticSummary(d, page.rows)
  assert.match(summary, /0xC0000135.*DLL/)
  assert.match(summary, /退出码  0xC0000135/)
  assert.doesNotMatch(JSON.stringify(page) + summary, /never-print-private|NaN/)
})
const local = () => new Diagnostics(new DiagnosticStore(undefined, sanitize))
const sample = { type: 'system', subtype: 'init', session_id: 'example', model: marker }
const echo = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: marker }] } }
const tool = (key: string, subtype = 'started') => ({
  type: 'tool_call',
  subtype,
  session_id: 'example',
  call_id: 'test',
  tool_call: { [key]: { args: { path: marker } } }
})
const reconnect = {
  type: 'connection',
  subtype: 'reconnecting',
  session_id: 'example',
  attempt: 1,
  endpoint_url: marker
}
const restart = {
  type: 'retry',
  subtype: 'starting',
  session_id: 'example',
  attempt: 1,
  is_resume: false
}
const success = { type: 'result', subtype: 'success', is_error: false, result: 'ok' }
type Scenario = {
  name: string
  packets: unknown[]
  // 只结束本轮的首因，以及进程的收尾方式。
  code?: Code
  exit?: number
  stoppedBy?: string
  last?: string
  fullAccess?: boolean
  // 只记入诊断，不影响本轮的警告。
  warning?: Partial<Diagnostic>
}
const scenarios: Scenario[] = [
  {
    name: '模型不符',
    packets: [{ ...sample, model: 'different' }, success],
    code: 'MODEL_MISMATCH',
    exit: 1,
    stoppedBy: 'plugin'
  },
  { name: '没有结果', packets: [sample, echo], code: 'RESULT_MISSING', exit: 0, stoppedBy: 'process' },
  {
    name: '进程退出',
    packets: [sample, echo, reconnect],
    code: 'PROCESS_EXITED',
    exit: 7,
    stoppedBy: 'process',
    last: 'connection',
    fullAccess: true
  },
  {
    name: '工具无法识别',
    packets: [sample, echo, tool('unknownToolCall'), tool('unknownToolCall', 'completed'), success],
    warning: { code: 'CURSOR_TOOL_UNSUPPORTED', tool: 'other', toolReason: 'unsupported' }
  },
  {
    name: '一行损坏',
    packets: [sample, echo, '{' + marker, success],
    warning: { code: 'STREAM_INVALID_JSON' }
  },
  {
    name: '完成的工具没有回执',
    packets: [sample, echo, tool('readToolCall'), tool('readToolCall', 'completed'), success],
    warning: { code: 'TOOL_RECEIPT_MISSING', tool: 'read', toolReason: 'missing_receipt' },
    fullAccess: true
  },
  {
    name: '重连、重试和重复通知',
    packets: [
      sample,
      echo,
      tool('shellToolCall'),
      reconnect,
      { ...reconnect, attempt: marker },
      restart,
      { type: 'connection', subtype: 'reconnected', session_id: 'example' },
      tool('shellToolCall'),
      { type: 'usage', subtype: 'model_call' },
      success
    ]
  }
]
for (const scenario of scenarios) {
  const { name, packets, code, exit = 0, fullAccess = false, warning } = scenario
  test((code ? '失败只结束本轮，两端记录同一首因：' : '本轮照常完成：') + name, async () => {
    const center = local(),
      work = local(),
      pipe = new EventEmitter()
    let receive!: (x: unknown) => void, close!: () => void
    const turns = [packets, [sample, echo, success]]
    const link: Link = {
      id: randomUUID(),
      name: marker,
      access: { cursor: '*' },
      send: (p) => pipe.emit('reply', p),
      onMessage: (f) => (receive = f),
      onClose: (f) => (close = f),
      close: () => close()
    }
    const adapter = {
      id: 'cursor' as const,
      name: 'Cursor',
      requiresTools: 2 as const,
      models: async () => cleanCatalog({ data: [{ model: marker }] }),
      async run() {
        throw Error('unexpected retry')
      },
      async open(host: Host) {
        // 使用实际的驱动、事件解析器和回执检查，只替换命令行子进程和本机套接字。
        return Object.assign(Object.create(HookedChat.prototype), {
          host,
          close(this: { closed: boolean }) {
            this.closed = true
          },
          async run(this: { drive: (...args: unknown[]) => Promise<void> }, input: Input) {
            const rows = turns.shift()!
            const child = Object.assign(new EventEmitter(), {
              stdout: new PassThrough(),
              stderr: new PassThrough(),
              stdin: new PassThrough(),
              pid: 1,
              exitCode: null as number | null,
              signalCode: null,
              kill: () => quit(1)
            })
            const quit = (status: number) => {
              if (child.exitCode !== null) return
              child.exitCode = status
              queueMicrotask(() => child.emit('close', status))
            }
            const channel = Object.assign(Object.create(HookChannel.prototype), {
              host,
              done: new Set(),
              close() {},
              onReady(fn: () => void) {
                fn()
              }
            })
            const spec = {
              prompt: marker,
              ...cursorEvents({
                input,
                channel,
                trace: host.trace?.(),
                confirm: (x) => x === marker,
                opened: () => {}
              })
            }
            const done = this.drive(input, spec, child, channel)
            child.stderr.write(marker)
            child.stdout.once('end', () => quit(rows === packets ? exit : 0))
            child.stdout.end(
              rows.map((p) => (typeof p === 'string' ? p : JSON.stringify(p)) + '\n').join('')
            )
            return done
          }
        })
      }
    }
    serveConnection(link, { binary: 'no-exec', diagnostics: center, adapters: { cursor: adapter } })
    const pending = once(pipe, 'reply', { signal: AbortSignal.timeout(2000) })
    receive({ kind: 'nativeModels', agent: 'cursor', sid: randomUUID() })
    assert.ok((await pending)[0].catalog)
    const refs: unknown[] = []
    const ended: string[] = []
    const settled: { type: string; text?: string }[] = []
    let diagnostic: unknown
    const w = new Conversation(
      {
        diagnostics: work,
        agent: 'cursor',
        project: { name: marker, path: '/sample' },
        model: marker,
        fullAccess,
        chat: true,
        event: (e) => {
          if (e.type === 'complete' || e.type === 'failure') settled.push(e)
        },
        ended: (s) => ended.push(s)
      },
      {
        binary: '',
        send: (p) => {
          if (p.kind === 'prompt') refs.push(p.ref)
          queueMicrotask(() => receive(p))
        },
        backlog: () => 0,
        changed() {},
        closed() {}
      }
    )
    pipe.on('reply', (p) => {
      if (p.diagnostic) diagnostic = p.diagnostic
      w.receive(p)
    })
    async function send() {
      const count = settled.length
      w.send(marker)
      for (let i = 0; i < 500 && settled.length === count; i++) await sleep(4)
      assert.equal(settled.length, count + 1)
      assert.equal(w.view.status, 'ready')
      return settled.at(-1)!
    }
    try {
      w.start()
      await w.ready
      const first = await send()
      const [ref] = refs
      assert.ok(validRef(ref))
      const a = await center.query({ device: link.id }, []),
        b = await work.query({}, [])
      assert.equal(a.total, code || warning ? 1 : 0)
      assert.equal(b.total, code ? 1 : 0)
      assert.ok(!JSON.stringify({ a, b, first, diagnostic }).includes(marker))
      const [row] = a.rows
      if (row) {
        assert.deepEqual(
          [row.ref, row.device, row.fullAccess, row.delivered],
          [ref, deviceKey(link.id), fullAccess, true]
        )
      }
      if (code) {
        assert.equal(first.type, 'failure')
        assert.ok(first.text!.includes('[' + code + ' · ' + ref + ']'))
        assert.deepEqual(diagnostic, { ref, code })
        assert.deepEqual(
          [row.code, row.level, row.exit, row.stoppedBy, row.canContinue],
          [code, 'error', exit, scenario.stoppedBy, true]
        )
        if (scenario.last) assert.equal(row.last, scenario.last)
        assert.deepEqual(
          [b.rows[0].code, b.rows[0].ref, b.rows[0].fullAccess, b.rows[0].canContinue],
          [code, ref, fullAccess, true]
        )
      } else {
        assert.deepEqual(first, { type: 'complete', text: 'ok' })
        assert.equal(diagnostic, undefined)
        if (warning) assert.partialDeepStrictEqual(row, { ...warning, level: 'warning' })
      }
      // 无论上一条结果如何，同一会话都能继续，也不再追加诊断。
      assert.deepEqual(await send(), { type: 'complete', text: 'ok' })
      assert.equal(new Set(refs).size, 2)
      assert.equal((await center.query({}, [])).total, a.total)
      assert.equal((await work.query({}, [])).total, b.total)
      assert.deepEqual(ended, [])
    } finally {
      w.stop()
      close()
      await center.close()
      await work.close()
    }
  })
}

test('首因之前的同类警告合并保留，首因之后不再追加或改写', async () => {
  const d = local()
  const trace = d.begin('center', 'stream', { agent: 'cursor' })
  trace.warn('STREAM_INVALID_JSON')
  trace.warn('STREAM_INVALID_JSON')
  const cause = { ref: trace.ref, code: 'PROCESS_EXITED' }
  assert.deepEqual(trace.fail('PROCESS_EXITED', { exit: 7 }), cause)
  assert.deepEqual(trace.fail('REQUEST_FAILED'), cause)
  trace.warn('STREAM_TOO_LARGE')
  const { rows } = await d.query({}, [])
  assert.deepEqual(rows.map((r) => [r.code, r.level, r.exit]).sort(), [
    ['PROCESS_EXITED', 'error', 7],
    ['STREAM_INVALID_JSON', 'warning', undefined]
  ])
  await d.close()
})

test('真正落盘后重启与复制只含固定字段，清空后不再恢复', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'diag-local-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'diagnostics.jsonl')
  const first = new Diagnostics(new DiagnosticStore(file, sanitize))
  const { ref } = first
    .begin(
      'center',
      'approval',
      { agent: 'cursor', model: marker, tool: marker, effort: marker },
      marker
    )
    .fail('APPROVAL_TIMEOUT')
  await first.close()
  const raw = readFileSync(file, 'utf8')
  assert.ok(raw.includes(ref) && !raw.includes(marker))
  const second = new Diagnostics(new DiagnosticStore(file, sanitize))
  const page = await second.query({ device: marker, ref }, [])
  assert.equal(page.total, 1)
  assert.ok(!(await diagnosticSummary(second, page.rows)).includes(marker))
  await second.store.clear()
  await second.close()
  const third = new Diagnostics(new DiagnosticStore(file, sanitize))
  assert.equal((await third.query({}, [])).total, 0)
  await third.close()
})
function start(work: Diagnostics) {
  const packets: Record<string, unknown>[] = []
  const w = new Conversation(
    {
      diagnostics: work,
      agent: 'cursor',
      project: { name: marker, path: '/sample' },
      model: 'grok-4.7',
      fullAccess: false,
      chat: true,
      event() {},
      ended() {}
    },
    { binary: '', send: (p) => packets.push(p), backlog: () => 0, changed() {}, closed() {} }
  )
  w.start()
  w.receive({ kind: 'event', event: { type: 'ready', model: 'grok-4.7' } })
  w.send(marker)
  return { w, ref: packets[1].ref as string }
}
test('同一台工作机两个窗口、旧中心与不匹配的编号、主动取消与断开', async () => {
  const work = local()
  const a = start(work),
    b = start(work),
    c = start(work)
  assert.notEqual(a.ref, b.ref)
  a.w.receive({
    kind: 'event',
    event: { type: 'failure', text: '旧版本' },
    diagnostic: { code: 'PROCESS_EXITED', ref: b.ref }
  })
  b.w.cancel()
  b.w.disconnected()
  c.w.disconnected()
  for (const { w } of [a, b, c]) w.stop()
  const page = await work.query({}, [])
  assert.equal(page.total, 3)
  assert.equal((await work.query({ ref: a.ref }, [])).rows[0].code, 'REQUEST_FAILED')
  assert.equal((await work.query({ ref: b.ref }, [])).rows[0].code, 'CANCELLED')
  assert.equal((await work.query({ ref: c.ref }, [])).rows[0].code, 'CONNECTION_LOST')
  await work.close()
})
test('拒绝和审批过期有不同记录，成功结算不再报错', async () => {
  const work = local()
  for (const expired of [false, true]) {
    const { w } = start(work)
    let approved = true
    const id = randomUUID()
    ;(w as any).ask({ id, text: marker }, (ok: boolean) => {
      approved = ok
    })
    w.approve(id, false, expired)
    assert.equal(approved, false)
    w.receive({ kind: 'event', event: { type: 'complete', text: 'ok' } })
    w.stop()
  }
  assert.deepEqual((await work.query({}, [])).rows.map((x) => x.code).sort(), [
    'APPROVAL_DENIED',
    'APPROVAL_TIMEOUT'
  ])
  await work.close()
})
test('诊断仅在本机，工作机隔离；禁用用量、敏感值、未知字段、存储失败', async () => {
  const a = local(),
    b = local()
  const trace = a.begin(
    'work',
    'stream',
    { model: marker, effort: marker, tool: marker, last: marker, signal: marker, cli: marker },
    marker,
    marker
  )
  trace.fail('API_FAILED', { http: 403, stoppedBy: 'provider' })
  trace.fail('SESSION_FAILED')
  const page = await a.query({ code: 'API_FAILED' }, [])
  assert.equal(page.total, 1)
  assert.equal(page.rows[0].http, 403)
  assert.equal(page.rows[0].model, 'other')
  assert.equal((await b.query({ ref: trace.ref }, [])).total, 0)
  const summary = await diagnosticSummary(a, [{ ...page.rows[0], message: marker } as any])
  assert.ok(
    summary.includes(trace.ref) && !summary.includes(marker) && !summary.includes(deviceKey(marker))
  )
  await assert.rejects(diagnosticSummary(b, page.rows))
  assert.ok(!JSON.stringify(page).includes(marker))
  assert.ok(
    !JSON.stringify(
      sanitize({ ...page.rows[0], message: marker, stack: marker, command: marker })
    ).includes(marker)
  )
  assert.equal(sanitize({ ...page.rows[0], code: 'constructor' }), undefined)
  a.store.record = () => {
    throw Error(marker)
  }
  assert.doesNotThrow(() => a.begin('center', 'close').fail('INTERRUPTED'))
  await a.close()
  await b.close()
})
test('签名校验、下载、安装和重连分别记录，中心只接收固定码和编号', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const center = local(),
    work = local()
  const link: Link = {
    id: randomUUID(),
    name: marker,
    send() {},
    onMessage() {},
    onClose() {},
    close() {}
  }
  const updates = deviceUpdates(link, '1.0.1', () => {}, center)
  let sid = ''
  link.send = (p: any) => {
    if (p.kind === 'releaseGet') sid = p.sid
    if (p.kind === 'deviceStatus') {
      assert.ok(!JSON.stringify(p).includes(marker))
      updates.report(p)
    }
  }
  const state: UpdateState = {
    status: 'idle',
    current: '1.0.0',
    offered: '',
    mode: 'off',
    message: '',
    percent: 0
  }
  const client = new UpdateClient(
    link,
    '',
    async () => {
      throw Error(marker)
    },
    state,
    () => false,
    () => {},
    work
  )
  client.offer('1.0.1', true, true)
  client.receive({ sid, index: 0, offset: 0, size: 1, body: '' })
  assert.equal(state.status, 'error')
  client.request('1.0.0', '1.0.1', randomUUID())
  client.receive({ sid, error: true })
  client.request('1.0.0', '1.0.1', randomUUID())
  t.mock.timers.tick(31000)
  const a = await center.query({}, []),
    b = await work.query({}, [])
  assert.deepEqual(a.rows.map((r) => r.ref).sort(), b.rows.map((r) => r.ref).sort())
  assert.deepEqual(a.rows.map((r) => r.code).sort(), [
    'UPDATE_DOWNLOAD',
    'UPDATE_INVALID',
    'UPDATE_TIMEOUT'
  ])
  const packet = { version: '1.0.0', managed: true, enabled: true, percent: 100 }
  updates.report({ ...packet, status: 'installing' })
  updates.report({ ...packet, status: 'error', diagnostic: { code: 'UPDATE_INSTALL', raw: marker } })
  updates.report({ ...packet, status: 'installing' })
  t.mock.timers.tick(120001)
  assert.equal((await center.query({ code: 'UPDATE_RECONNECT' }, [])).total, 1)
  assert.equal((await center.query({ code: 'UPDATE_INSTALL' }, [])).total, 1)
  assert.ok(!JSON.stringify(await center.query({}, [])).includes(marker))
  client.close()
  await center.close()
  await work.close()
})
