// 工具诊断脱敏、落盘、查询与旧数据兼容回归测试。全部使用合成数据和临时目录，不联网。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { Diagnostics, sanitize } from '../src/core/diagnostics.ts'
import type { Diagnostic, DiagnosticStep } from '../src/protocol.ts'

const marker = 'never-print-private'
const ref = 'ERR-0123456789ABCDEF'
const legacyRef = 'ERR-FEDCBA9876543210'
const base: Diagnostic = {
  at: Date.now(),
  ref,
  version: '0.19.7',
  stage: 'tool',
  level: 'error',
  side: 'center',
  code: 'TOOL_FAILED'
}
const mcpTools = ['list_files', 'read_file', 'write_file', 'run_command']
const structuredTools = ['fs.read', 'fs.list', 'search', 'fs.write', 'fs.delete', 'shell']
const legacyTools = [
  'read',
  'write',
  'delete',
  'ls',
  'grep',
  'search',
  'shell',
  'fs.read',
  'fs.write',
  'fs.delete',
  'fs.list',
  'webSearch',
  'webFetch',
  'other',
  'mcp',
  'edit'
]
const allowedTools = new Set([...mcpTools, ...structuredTools, ...legacyTools])
const tempFile = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'tool-diag-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'logs', 'diagnostics.jsonl')
}

test('sanitize 保留新增工具字段、布尔 false 和数值 0', () => {
  const steps: DiagnosticStep[] = [
    { ms: 0, phase: 'requested', tool: 'fs.read', seq: 1 },
    { ms: 0, phase: 'failed', tool: 'list_files', seq: 1, reason: 'permission_denied', exit: 0 }
  ]
  const out = sanitize({
    ...base,
    fullAccess: false,
    tool: 'fs.read',
    toolPhase: 'failed',
    toolReason: 'permission_denied',
    toolSeq: 1,
    toolMs: 0,
    toolExit: 0,
    connection: 'reconnected',
    steps
  })
  assert.ok(out)
  assert.equal(out.fullAccess, false)
  assert.ok(Object.hasOwn(out, 'fullAccess'))
  assert.equal(out.tool, 'fs.read')
  assert.equal(out.toolPhase, 'failed')
  assert.equal(out.toolReason, 'permission_denied')
  assert.equal(out.toolSeq, 1)
  assert.equal(out.toolMs, 0)
  assert.ok(Object.hasOwn(out, 'toolMs'))
  assert.equal(out.toolExit, 0)
  assert.ok(Object.hasOwn(out, 'toolExit'))
  assert.equal(out.connection, 'reconnected')
  assert.deepEqual(out.steps, steps)

  const full = sanitize({ ...base, fullAccess: true, toolSeq: 2, toolMs: 7, toolExit: 1 })
  assert.equal(full?.fullAccess, true)
  assert.equal(full?.toolSeq, 2)
  assert.equal(full?.toolMs, 7)
  assert.equal(full?.toolExit, 1)
})

test('工具名白名单包含 MCP 四个全名、结构化六个全名和旧枚举', () => {
  for (const name of allowedTools) {
    const top = sanitize({ ...base, tool: name, toolPhase: 'running', toolSeq: 1 })
    assert.equal(top?.tool, name, name)
    const step = sanitize({ ...base, steps: [{ ms: 1, phase: 'started', tool: name, seq: 1 }] })
    assert.equal(step?.steps?.[0]?.tool, name, name)
  }
})

test('未知工具名归入 other，不保留原始文本', () => {
  const out = sanitize({ ...base, tool: marker })
  assert.ok(out)
  assert.equal(out.tool, 'other')
  assert.ok(!JSON.stringify(out).includes(marker))
  const step = sanitize({ ...base, steps: [{ ms: 0, phase: 'started', tool: marker }] })
  assert.ok(!JSON.stringify(step).includes(marker))
  for (const row of step?.steps ?? []) assert.ok(!row.tool || allowedTools.has(row.tool))
})

test('新字段任意非法文本、原始 ID 和参数不进入记录', () => {
  const out = sanitize({
    ...base,
    fullAccess: marker,
    tool: marker,
    toolPhase: marker,
    toolReason: marker,
    connection: marker,
    toolSeq: 0,
    toolMs: -1,
    toolExit: 1.5,
    steps: [
      {
        ms: 0,
        phase: marker,
        tool: marker,
        seq: 1,
        reason: marker,
        exit: 0,
        args: { path: marker },
        callId: marker
      },
      {
        ms: 0,
        phase: 'started',
        tool: marker,
        seq: 0,
        reason: marker,
        exit: 1,
        args: { path: marker },
        callId: marker
      },
      { ms: -1, phase: 'failed', reason: 'permission_denied' },
      null,
      marker
    ],
    toolCallId: marker,
    sessionId: marker,
    callId: marker,
    args: { path: marker, content: marker },
    command: marker,
    path: marker,
    message: marker
  })
  assert.ok(out)
  assert.ok(!JSON.stringify(out).includes(marker))
  for (const key of ['toolCallId', 'sessionId', 'callId', 'args', 'command', 'path', 'message'])
    assert.equal(Object.hasOwn(out, key), false, key)
  assert.equal(out.fullAccess, undefined)
  assert.equal(out.tool, 'other')
  assert.equal(out.toolPhase, undefined)
  assert.equal(out.toolReason, undefined)
  assert.equal(out.connection, undefined)
  assert.equal(out.toolSeq, undefined)
  assert.equal(out.toolMs, undefined)
  assert.equal(out.toolExit, undefined)
  for (const step of out.steps ?? []) {
    assert.equal(Object.hasOwn(step, 'args'), false)
    assert.equal(Object.hasOwn(step, 'callId'), false)
    assert.ok(step.phase === 'started' || step.phase === 'failed')
    assert.equal(step.reason, step.reason === undefined ? undefined : 'permission_denied')
    if (step.tool !== undefined) assert.ok(allowedTools.has(step.tool), step.tool)
  }
})

test('ms、seq 只接受非负安全整数且 seq 从 1 开始', () => {
  for (const bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1'])
    for (const key of ['toolSeq', 'toolMs'] as const) {
      const out = sanitize({ ...base, [key]: bad })
      assert.equal(out?.[key], undefined, `${key}=${String(bad)}`)
    }
  assert.equal(sanitize({ ...base, toolSeq: 0 })?.toolSeq, undefined)
  for (const bad of [1.5, NaN, Infinity, '0']) {
    const out = sanitize({ ...base, toolExit: bad })
    assert.equal(out?.toolExit, undefined, String(bad))
  }
  const ok = sanitize({ ...base, toolSeq: 1, toolMs: 0, toolExit: 0 })
  assert.equal(ok?.toolSeq, 1)
  assert.equal(ok?.toolMs, 0)
  assert.equal(ok?.toolExit, 0)
})

test('步骤轨迹有界，只保留最近 10 步且丢弃非法项', () => {
  const steps: DiagnosticStep[] = Array.from({ length: 14 }, (_, i) => ({
    ms: i,
    phase: i === 13 ? 'failed' : 'started',
    tool: i % 2 ? 'fs.list' : 'list_files',
    seq: i + 1,
    ...(i === 13 ? { reason: 'permission_denied' as const, exit: 0 } : {})
  }))
  const out = sanitize({ ...base, steps })
  assert.equal(out?.steps?.length, 10)
  assert.deepEqual(out?.steps, steps.slice(-10))
  assert.equal(sanitize({ ...base, steps: marker })?.steps, undefined)

  const dirty = sanitize({
    ...base,
    steps: [
      null,
      { ms: -1, phase: 'started' },
      { ms: 0, phase: marker },
      { ms: 0, phase: 'started', tool: marker, seq: 0, reason: marker, exit: 1.5, args: marker }
    ]
  })
  assert.ok(!JSON.stringify(dirty).includes(marker))
  for (const step of dirty?.steps ?? []) {
    assert.equal(step.phase, 'started')
    assert.equal(step.seq, undefined)
    assert.equal(step.reason, undefined)
    assert.equal(step.exit, undefined)
    assert.ok(!step.tool || allowedTools.has(step.tool))
  }
})

test('旧行仍可读，结构化新行落盘重开后保留 false 与 0，按编号查询往返', async (t) => {
  const file = tempFile(t)
  const legacy = {
    at: Date.now() - 10_000,
    ref: legacyRef,
    version: '0.19.6',
    stage: 'stream',
    level: 'error',
    side: 'center',
    code: 'API_FAILED',
    agent: 'codex',
    model: 'gpt-5',
    http: 500,
    delivered: true
  }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(legacy) + '\n')

  const first = new Diagnostics(new DiagnosticStore(file, sanitize))
  const old = await first.query({ ref: legacyRef }, [])
  assert.equal(old.total, 1)
  assert.equal(old.rows[0].ref, legacyRef)
  assert.equal(old.rows[0].code, 'API_FAILED')
  assert.equal(old.rows[0].version, '0.19.6')
  assert.equal(old.rows[0].http, 500)
  assert.equal(old.rows[0].delivered, true)
  assert.equal(old.rows[0].fullAccess, undefined)
  assert.equal(old.rows[0].toolPhase, undefined)
  assert.equal(old.rows[0].steps, undefined)
  assert.ok(old.rows[0].message.length > 0)

  const steps: DiagnosticStep[] = [
    { ms: 0, phase: 'requested', tool: 'fs.read', seq: 1 },
    { ms: 0, phase: 'failed', tool: 'fs.read', seq: 1, reason: 'permission_denied', exit: 0 }
  ]
  const trace = first.begin('work', 'tool', {
    fullAccess: false,
    agent: 'cursor',
    tool: 'fs.read',
    toolPhase: 'failed',
    toolReason: 'permission_denied',
    toolSeq: 1,
    toolMs: 0,
    toolExit: 0,
    connection: 'reconnected',
    steps
  })
  trace.fail('TOOL_FAILED')
  await first.close()

  const disk = readFileSync(file, 'utf8')
  assert.ok(disk.includes(trace.ref))
  assert.ok(!disk.includes(marker))

  const second = new Diagnostics(new DiagnosticStore(file, sanitize))
  const page = await second.query({ ref: trace.ref }, [])
  assert.equal(page.total, 1)
  const row = page.rows[0]
  assert.equal(row.ref, trace.ref)
  assert.equal(row.side, 'work')
  assert.equal(row.code, 'TOOL_FAILED')
  assert.equal(row.fullAccess, false)
  assert.ok(Object.hasOwn(row, 'fullAccess'))
  assert.equal(row.tool, 'fs.read')
  assert.equal(row.toolPhase, 'failed')
  assert.equal(row.toolReason, 'permission_denied')
  assert.equal(row.toolSeq, 1)
  assert.equal(row.toolMs, 0)
  assert.ok(Object.hasOwn(row, 'toolMs'))
  assert.equal(row.toolExit, 0)
  assert.ok(Object.hasOwn(row, 'toolExit'))
  assert.equal(row.connection, 'reconnected')
  assert.deepEqual(row.steps, steps)
  assert.ok(row.message.length > 0)
  assert.equal((await second.query({ ref: legacyRef }, [])).total, 1)
  await second.close()
})

test('磁盘与写入都过滤新字段中的敏感文本、原始 ID 和参数', async (t) => {
  const file = tempFile(t)
  const dirty = {
    ...base,
    ref: legacyRef,
    at: Date.now() - 1000,
    fullAccess: false,
    tool: marker,
    toolPhase: marker,
    toolReason: marker,
    connection: marker,
    toolSeq: 1,
    toolMs: 0,
    toolExit: 0,
    steps: [
      {
        ms: 0,
        phase: 'started',
        tool: marker,
        seq: 1,
        reason: marker,
        args: { path: marker },
        callId: marker
      },
      { ms: 0, phase: marker, reason: marker }
    ],
    callId: marker,
    toolCallId: marker,
    args: { command: marker },
    sessionId: marker
  }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(dirty) + '\n')

  const fromDisk = new Diagnostics(new DiagnosticStore(file, sanitize))
  const page = await fromDisk.query({ ref: legacyRef }, [])
  assert.equal(page.total, 1)
  assert.ok(!JSON.stringify(page).includes(marker))
  const row = page.rows[0]
  assert.equal(row.fullAccess, false)
  assert.equal(row.tool, 'other')
  assert.equal(row.toolPhase, undefined)
  assert.equal(row.toolReason, undefined)
  assert.equal(row.connection, undefined)
  assert.equal(row.toolSeq, 1)
  assert.equal(row.toolMs, 0)
  assert.equal(row.toolExit, 0)
  for (const key of ['callId', 'toolCallId', 'args', 'sessionId'])
    assert.equal(Object.hasOwn(row, key), false, key)
  for (const step of row.steps ?? []) {
    assert.equal(Object.hasOwn(step, 'args'), false)
    assert.equal(Object.hasOwn(step, 'callId'), false)
  }
  await fromDisk.close()
  assert.ok(!readFileSync(file, 'utf8').includes(marker))

  const memory = new Diagnostics(new DiagnosticStore(undefined, sanitize))
  const trace = memory.begin('center', 'tool', {
    fullAccess: marker,
    tool: marker,
    toolPhase: marker,
    toolReason: marker,
    connection: marker,
    toolSeq: 0,
    toolMs: -1,
    toolExit: 1.5,
    steps: [{ ms: 0, phase: marker, tool: marker, reason: marker, args: marker }],
    callId: marker
  } as any)
  trace.fail('TOOL_FAILED', {
    reason: marker,
    command: marker,
    toolReason: marker,
    exit: marker
  } as any)
  const memoryPage = await memory.query({ ref: trace.ref }, [])
  assert.equal(memoryPage.total, 1)
  assert.ok(!JSON.stringify(memoryPage).includes(marker))
  assert.equal(memoryPage.rows[0].tool, 'other')
  assert.equal(memoryPage.rows[0].toolSeq, undefined)
  assert.equal(memoryPage.rows[0].toolMs, undefined)
  assert.equal(memoryPage.rows[0].toolExit, undefined)
  for (const key of ['callId', 'reason', 'command'])
    assert.equal(Object.hasOwn(memoryPage.rows[0], key), false, key)
  await memory.close()
})
