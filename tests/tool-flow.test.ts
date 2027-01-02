import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Diagnostics, sanitize } from '../src/core/diagnostics.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { diagnosticSummary } from '../src/core/diagnostic-copy.ts'
import { beginTool, toolOutcome, executorPacket, recordCommand } from '../src/core/tool-diagnostic.ts'
import { dshNames } from '../src/agents/hooked/dsh-tools.ts'
import { unknownResult, WorkMcp, workTools } from '../src/antigravity/mcp.ts'
import { AntigravitySession } from '../src/antigravity/session.ts'
import { ProcessChat } from '../src/agents/process-chat.ts'
import { Conversation } from '../src/core/conversation.ts'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const marker = 'private-placeholder'
const local = () => new Diagnostics(new DiagnosticStore(undefined, sanitize))
test('启动握手前子进程退出仍可追溯首因', { timeout: 8000 }, async (t) => {
  const d = local()
  t.after(() => d.close())
  const trace = d.begin('center', 'model')
  class Driver extends ProcessChat {
    handle() {}
    async prepare() {}
    async submit() {}
    async interrupt() {}
    async start() {
      this.launch(join(this.cwd, 'missing-tool-binary'), [], {})
      await this.request('1', { id: 1 })
    }
  }
  const chat = new Driver(
    {
      windows: false,
      model: 'test',
      trace: () => trace,
      lost() {
        assert.fail('not opened')
      },
      async tool() {
        return ''
      }
    },
    'test',
    { failed: 'failed', cancelled: 'cancelled' }
  )
  t.after(() => chat.close())
  await assert.rejects(chat.start())
  trace.fail('REQUEST_FAILED')
  const row = (await d.query({}, [])).rows[0]
  assert.equal(row.code, 'PROCESS_START')
  assert.equal(row.stage, 'handshake')
  assert.equal(row.systemCode, 'ENOENT')
})
test('Antigravity 忽略过期回执，超大回执照常交付，无法识别的回执作为错误告诉模型', async (t) => {
  const d = local()
  t.after(() => d.close())
  const trace = d.begin('center', 'model', { agent: 'antigravity' })
  let failures = 0
  const session = new AntigravitySession({
    model: 'test',
    windows: false,
    fullAccess: false,
    emit() {},
    tool() {},
    fatal() {
      failures++
    },
    trace: () => trace
  })
  const received: unknown[][] = []
  Object.assign(session, {
    turn: 't',
    call: { id: 'i', finish: (...result: unknown[]) => received.push(result) }
  })
  session.result({ turn: 'stale', id: 'i', output: 'late' })
  session.result({ turn: 't', id: 'other', output: 'late' })
  assert.deepEqual(received, [])
  const large = 'x'.repeat(2000000)
  session.result({ turn: 't', id: 'i', output: large })
  session.result({ turn: 't', id: 'i', output: { text: 'late' } })
  assert.equal(received.length, 2)
  assert.ok(received[0][0] === large)
  assert.equal(received[0][1], false)
  assert.deepEqual(received[1], [unknownResult, true, 'invalid_response'])
  assert.equal(failures, 0)
  const rows = (await d.query({}, [])).rows
  assert.deepEqual(
    rows.map((r) => [r.code, r.toolReason]),
    [
      ['TOOL_SEQUENCE', 'id_mismatch'],
      ['TOOL_SEQUENCE', 'turn_mismatch']
    ]
  )
})
test('工作机审批超时只回传过期标记，手动拒绝不带该标记', async (t) => {
  const d = local()
  t.after(() => d.close())
  const packets: Record<string, unknown>[] = []
  const w = new Conversation(
    {
      diagnostics: d,
      agent: 'cursor',
      project: { name: marker, path: process.cwd() },
      model: 'test',
      fullAccess: false,
      chat: true,
      event() {},
      ended() {}
    },
    { binary: '', send: (p) => packets.push(p), backlog: () => 0, changed() {}, closed() {} }
  )
  t.after(() => w.stop())
  w.start()
  w.receive({ kind: 'event', event: { type: 'ready', model: 'test', fullAccess: false } })
  w.send('test')
  for (const expired of [false, true]) {
    const id = randomUUID()
    const request = { command: 'sample', cwd: process.cwd(), id, type: 'approval' }
    ;(w as any).command(request)
    w.approve(w.view.approval!.id, false, expired)
    assert.deepEqual(packets.at(-1), {
      kind: 'approve',
      sid: packets[0].sid,
      id,
      accept: false,
      ...(expired && { expired: true })
    })
  }
  const rows = (await d.query({}, [])).rows
  assert.deepEqual(
    rows.map((r) => r.toolReason),
    ['approval_timeout', 'rejected']
  )
})
test('告警数量有上限且显式标记省略，保留最终故障', async (t) => {
  const d = local()
  t.after(() => d.close())
  const trace = d.begin('work', 'tool')
  for (let toolExit = 1; toolExit <= 30; toolExit++)
    trace.warn('TOOL_FAILED', { tool: 'shell', toolExit })
  trace.fail('CONNECTION_LOST')
  const { rows } = await d.query({}, [])
  assert.equal(rows.length, 18)
  assert.deepEqual(
    rows.slice(0, 2).map((r) => r.code),
    ['CONNECTION_LOST', 'WARNINGS_TRUNCATED']
  )
})
test('通用与结构化工具均能区分回执及操作结果，连续失败可以单独查询复制', async (t) => {
  const d = local()
  t.after(() => d.close())
  const trace = d.begin('center', 'stream', { agent: 'cursor', fullAccess: true })
  const tools = [
    'fs.read',
    'fs.list',
    'search',
    'fs.write',
    'fs.delete',
    'shell',
    ...workTools.map((t) => t.name)
  ]
  for (const tool of tools) {
    const json = tool.includes('.') || ['search', 'shell'].includes(tool)
    const output = json ? JSON.stringify({ error: 'permission_denied', message: marker }) : marker
    const finish = beginTool(trace, tool, 'sent')
    finish?.(toolOutcome(tool, output, !json, 'permission_denied'))
  }
  trace.fail('TOOL_SEQUENCE', {
    tool: 'ls',
    toolPhase: 'invalid',
    toolReason: 'missing_start',
    confirmed: false
  })
  const { rows } = await d.query({ ref: trace.ref }, [])
  assert.equal(rows.length, tools.length + 1)
  assert.equal(rows[0].tool, 'ls')
  assert.equal(rows[0].toolSeq, undefined)
  assert.equal(rows[0].confirmed, false)
  assert.equal(rows[0].steps?.length, 10)
  for (const [i, tool] of tools.entries()) {
    const row = rows.find((r) => r.toolSeq === i + 1)!
    assert.equal(row.tool, tool)
    assert.equal(row.toolReason, 'permission_denied')
    assert.equal(row.confirmed, true)
    assert.equal(row.fullAccess, true)
    assert.equal(row.steps?.at(-1)?.seq, i + 1)
    assert.ok((await diagnosticSummary(d, [row])).includes('工具  ' + tool + '\n'))
  }
  assert.ok(!JSON.stringify(rows).includes(marker))
  for (const tool of dshNames) assert.equal(sanitize({ ...rows[0], tool })?.tool, tool)
})
test('只按工具规定的响应分类，不读取文件内容或命令输出中的伪造错误', () => {
  const output = '{"error":"rejected","exitCode":5}'
  assert.deepEqual(toolOutcome('read_file', output, false), {})
  assert.deepEqual(toolOutcome('run_command', '退出码 0\n' + output, false), { exit: 0 })
  assert.equal(toolOutcome('run_command', '退出码 12\n' + marker, false).reason, 'command_exit')
  assert.equal(toolOutcome('shell', '{"exitCode":3}', false).reason, 'command_exit')
  assert.equal(toolOutcome('shell', '{}', false).reason, 'invalid_response')
  assert.equal(
    toolOutcome('shell', '{"error":"failed","detail":"command_timeout"}', false).reason,
    'command_timeout'
  )
  assert.equal(
    toolOutcome('fs.write', '{"error":"rejected","detail":"approval_timeout"}', false).reason,
    'approval_timeout'
  )
  assert.equal(toolOutcome('list_files', marker, true, marker).reason, 'failed')
})
test('执行器并行交错、审批与命令结束按独立请求核对，下一轮不会串号', async (t) => {
  const d = local()
  t.after(() => d.close())
  const trace = d.begin('work', 'exec', { agent: 'codex', fullAccess: false })
  const other = d.begin('work', 'exec', { agent: 'codex', fullAccess: true })
  const batch = [
    'fs/readFile',
    'fs/readDirectory',
    'fs/canonicalize',
    'fs/getMetadata',
    'fs/getMetadataBatch',
    'fs/writeFile',
    'fs/createDirectory',
    'fs/remove',
    'process/start'
  ]
  for (const [i, method] of batch.entries())
    executorPacket(trace, { id: marker + i, method, params: { path: marker } }, true)
  for (const [i] of Array.from(batch.entries()).reverse()) {
    const r = { id: marker + i, error: { code: -32004, message: marker } }
    executorPacket(other, r, false)
    executorPacket(trace, r, false)
  }
  recordCommand(trace, {
    type: 'command',
    text: marker,
    cwd: marker,
    id: marker,
    status: 'failed',
    durationMs: 30,
    exitCode: 42
  })
  const { rows } = await d.query({}, [])
  assert.equal(rows.length, batch.length + 1)
  assert.equal(rows[0].toolExit, 42)
  assert.equal(rows[0].exit, undefined)
  assert.equal(rows[0].toolMs, 30)
  for (const [i, tool] of batch.entries())
    assert.equal(rows.find((r) => r.toolSeq === i + 1)?.tool, tool)
  assert.equal((await d.query({ ref: other.ref }, [])).total, 0)
  assert.ok(!JSON.stringify(rows).includes(marker))
})
test('工具等待超时保留未确认操作，成功后模型超时不沿用旧工具', async (t) => {
  const d = local()
  t.after(() => d.close())
  for (const done of [true, false]) {
    const trace = d.begin('center', 'model')
    const finish = beginTool(trace, 'read_file', 'sent')
    if (done) finish?.({})
    trace.fail('TIMEOUT')
    const row = (await d.query({ ref: trace.ref }, [])).rows[0]
    assert.equal(row.tool, done ? undefined : 'read_file')
    assert.equal(row.toolReason, done ? undefined : 'receipt_timeout')
    assert.equal(row.confirmed, done ? undefined : false)
  }
})
test('MCP 参数和工具名在执行前拒绝也记录固定原因', async (t) => {
  const d = local()
  const trace = d.begin('center', 'rpc')
  const server = new WorkMcp(
    async () => assert.fail('unexpected execution'),
    () => trace
  )
  t.after(async () => {
    server.close()
    await d.close()
  })
  const url = await server.listen()
  for (const name of [marker, 'read_file']) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { secret: marker } }
      })
    })
    assert.equal((await res.json()).error.code, -32602)
  }
  const { rows } = await d.query({}, [])
  assert.deepEqual(
    rows.map((r) => r.toolReason),
    ['invalid_request', 'unknown_tool']
  )
  assert.ok(!JSON.stringify(rows).includes(marker))
})
