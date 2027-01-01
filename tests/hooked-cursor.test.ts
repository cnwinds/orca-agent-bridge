import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { cursorHook } from '../src/agents/hooked/cursor-hook.ts'
import { cursorProfile, inspectProfile, verified } from '../src/agents/hooked/profiles.ts'
import { preload } from '../src/agents/hooked/preload.ts'
import { cursorEvents } from '../src/agents/hooked/cursor-events.ts'
import type { HookChannel } from '../src/agents/hooked/channel.ts'
import type { Input } from '../src/agents/process-chat.ts'
import { Fault } from '../src/core/diagnostics.ts'
import type { Counts } from '../src/core/meter.ts'

// cursorEvents 离线测试：合成事件，不发请求，不依赖 CLI。
function eventsSetup(
  text: string,
  options: {
    receipts?: Array<string | { name: string; id: string }>
    resume?: string
    confirm?: (model: unknown) => boolean
  } = {}
) {
  const deltas: string[] = []
  const usages: Counts[] = []
  const retries: Array<{ attempt?: number; maxAttempts?: number; args: number }> = []
  let retryEnds = 0
  let progress = 0
  let saved = ''
  const input: Input = {
    model: 'composer-2.5',
    text,
    signal: new AbortController().signal,
    delta: (part) => deltas.push(part),
    progress: () => void progress++,
    usage: (counts) => usages.push(counts),
    retry: (...args: [attempt?: number, maxAttempts?: number]) => {
      retries.push({ attempt: args[0], maxAttempts: args[1], args: args.length })
    },
    retryEnd: () => void retryEnds++
  }
  const receipts = (options.receipts ?? ['read']).map((row) =>
    typeof row === 'string' ? { name: row, id: 'c1' } : row
  )
  const channel = {
    consume(names: readonly string[], id?: string) {
      const i = receipts.findIndex((r) => names.includes(r.name) && (!id || !r.id || r.id === id))
      if (i < 0) throw Error('没有对应的工作机调用。')
      receipts.splice(i, 1)
    }
  } as unknown as HookChannel
  const confirm = options.confirm ?? ((model) => model === 'composer-2.5')
  const events = cursorEvents(
    input,
    channel,
    confirm,
    (id) => {
      saved = id
    },
    options.resume
  )
  const packet = (p: object) => events.packet({ ...p })
  return {
    deltas,
    usages,
    retries,
    retryEnds: () => retryEnds,
    progress: () => progress,
    saved: () => saved,
    packet,
    finish: () => events.finish()
  }
}
const init = (session = 'session-1', model = 'composer-2.5') => ({
  type: 'system',
  subtype: 'init',
  model,
  session_id: session
})
const echo = (text: string) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'text', text }] }
})
test('Cursor 仅非空推理增量通知进展，推理内容不进入答复', () => {
  const s = eventsSetup('检查')
  s.packet(init())
  s.packet(echo('检查'))
  s.packet({ type: 'thinking', subtype: 'delta', text: '  ' })
  s.packet({ type: 'thinking', subtype: 'delta', text: '片段' })
  s.packet({ type: 'thinking', subtype: 'completed', text: '片段' })
  assert.equal(s.progress(), 1)
  assert.deepEqual(s.deltas, [])
})
const usage = (overrides: object) => ({
  type: 'usage',
  subtype: 'model_call',
  model_call_id: 'mc1',
  session_id: 'session-1',
  usage: {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 2,
    cacheWriteTokens: 1,
    totalTokens: 18,
    ...overrides
  }
})
const toolCall = (subtype: string, callId = 'c1', key = 'readToolCall') => ({
  type: 'tool_call',
  subtype,
  call_id: callId,
  session_id: 'session-1',
  tool_call: { [key]: {} }
})
const assistant = (...parts: string[]) => ({
  type: 'assistant',
  session_id: 'session-1',
  message: { content: parts.map((text) => ({ type: 'text', text })) }
})
const result = (overrides: object) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'final',
  session_id: 'session-1',
  usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
  ...overrides
})
const throwsCode = (fn: () => void, code: string, tool?: string) => {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof Fault)
    assert.equal(err.code, code)
    if (tool) assert.equal(err.details.tool, tool)
    return true
  })
}
const webStart = (
  kind: 'search' | 'fetch',
  call = 'w1',
  extras: { session?: string; arg?: string; toolCallId?: string; outerId?: string } = {}
) => {
  const toolCallId = extras.toolCallId ?? call
  const key = kind === 'search' ? 'webSearchToolCall' : 'webFetchToolCall'
  const args =
    kind === 'search'
      ? { searchTerm: extras.arg ?? 'synthetic-term', toolCallId }
      : { url: extras.arg ?? 'https://example.invalid/page', toolCallId }
  return {
    type: 'tool_call',
    subtype: 'started',
    call_id: call,
    session_id: extras.session ?? 'session-1',
    model_call_id: 'mc-web',
    timestamp_ms: 1,
    tool_call: {
      [key]: { args },
      hookAdditionalContexts: [],
      toolCallId: extras.outerId ?? call,
      startedAtMs: '1'
    }
  }
}
const webQuery = (
  kind: 'search' | 'fetch',
  id: number,
  call = 'w1',
  extras: { session?: string; arg?: string; skipApproval?: boolean } = {}
) => ({
  type: 'interaction_query',
  subtype: 'request',
  query_type: kind === 'search' ? 'webSearchRequestQuery' : 'webFetchRequestQuery',
  session_id: extras.session ?? 'session-1',
  timestamp_ms: 2,
  query: {
    id,
    [kind === 'search' ? 'webSearchRequestQuery' : 'webFetchRequestQuery']:
      kind === 'search'
        ? { args: { searchTerm: extras.arg ?? 'synthetic-term', toolCallId: call } }
        : {
            args: { url: extras.arg ?? 'https://example.invalid/page', toolCallId: call },
            skipApproval: extras.skipApproval ?? false
          }
  }
})
const webReply = (
  kind: 'search' | 'fetch',
  id: number,
  extras: { session?: string; approved?: boolean; reason?: string } = {}
) => ({
  type: 'interaction_query',
  subtype: 'response',
  query_type: kind === 'search' ? 'webSearchRequestQuery' : 'webFetchRequestQuery',
  session_id: extras.session ?? 'session-1',
  timestamp_ms: 3,
  response: {
    id,
    [kind === 'search' ? 'webSearchRequestResponse' : 'webFetchRequestResponse']: extras.approved
      ? { approved: {} }
      : { rejected: { reason: extras.reason ?? 'User Rejected' } }
  }
})
const webDone = (
  kind: 'search' | 'fetch',
  call = 'w1',
  extras: { session?: string; result?: object; toolCallId?: string } = {}
) => {
  const toolCallId = extras.toolCallId ?? call
  const key = kind === 'search' ? 'webSearchToolCall' : 'webFetchToolCall'
  const args =
    kind === 'search'
      ? { searchTerm: 'synthetic-term', toolCallId }
      : { url: 'https://example.invalid/page', toolCallId }
  return {
    type: 'tool_call',
    subtype: 'completed',
    call_id: call,
    session_id: extras.session ?? 'session-1',
    model_call_id: 'mc-web',
    timestamp_ms: 4,
    tool_call: {
      [key]: { args, result: extras.result ?? { rejected: { reason: 'User Rejected' } } },
      hookAdditionalContexts: [],
      toolCallId,
      startedAtMs: '1',
      completedAtMs: '2'
    }
  }
}
const rejectWeb = (s: ReturnType<typeof eventsSetup>, kind: 'search' | 'fetch', call = 'w1', id = 1) => {
  s.packet(webStart(kind, call))
  s.packet(webQuery(kind, id, call))
  s.packet(webReply(kind, id))
  s.packet(webDone(kind, call))
}

test('cursorEvents：正常流输出增量与用量并保存会话', () => {
  const s = eventsSetup('任务说明')
  s.packet(init())
  s.packet(echo('任务说明'))
  s.packet({ type: 'thinking', session_id: 'session-1' })
  s.packet(usage({}))
  s.packet(toolCall('started'))
  s.packet(toolCall('completed'))
  s.packet(assistant('回答一 ', '回答二'))
  s.packet(result({}))
  s.finish()
  assert.deepEqual(s.deltas, ['回答一 ', '回答二'])
  assert.deepEqual(s.usages, [{ total: 7, input: 3, output: 4, cached: 0, aggregate: true }])
  assert.equal(s.saved(), 'session-1')
})
test('cursorEvents：结果无用量时回退到逐次调用的用量', () => {
  const s = eventsSetup('任务说明')
  s.packet(init())
  s.packet(echo('任务说明'))
  s.packet(usage({}))
  s.packet(result({ usage: undefined }))
  s.finish()
  assert.deepEqual(s.usages, [{ total: 18, input: 13, output: 5, cached: 2, write: 1 }])
})
const reconnecting = {
  type: 'connection',
  subtype: 'reconnecting',
  session_id: 'session-1',
  timestamp_ms: 100,
  attempt: 1,
  endpoint_url: 'https://example.invalid/never-display'
}
const reconnected = { type: 'connection', subtype: 'reconnected', session_id: 'session-1' }
const retry = {
  type: 'retry',
  subtype: 'starting',
  session_id: 'session-1',
  attempt: 1,
  is_resume: true
}
const checkpoint = {
  type: 'retry',
  subtype: 'resuming',
  session_id: 'session-1',
  attempt: 1,
  checkpoint_turn_count: 0
}
function startedTurn() {
  const s = eventsSetup('检查')
  s.packet(init())
  s.packet(echo('检查'))
  return s
}
test('Cursor 只忽略重连后已经核对过且完全相同的单次完成通知', () => {
  const s = startedTurn()
  const done = toolCall('completed')
  s.packet(toolCall('started'))
  s.packet(done)
  throwsCode(() => s.packet(done), 'TOOL_SEQUENCE')
  s.packet(reconnecting)
  assert.deepEqual(s.retries, [{ attempt: 1, maxAttempts: undefined, args: 1 }])
  s.packet(reconnected)
  assert.equal(s.retryEnds(), 1)
  throwsCode(
    () => s.packet({ ...done, tool_call: { readToolCall: { result: { other: true } } } }),
    'TOOL_SEQUENCE'
  )
  s.packet(done)
  assert.deepEqual(s.retries, [{ attempt: 1, maxAttempts: undefined, args: 1 }])
  assert.equal(s.retryEnds(), 1)
  throwsCode(() => s.packet(done), 'TOOL_SEQUENCE')
  throwsCode(() => s.packet(toolCall('started')), 'TOOL_SEQUENCE')
  s.packet(result({}))
  s.finish()
})
test('Cursor 区分完成缺少开始、工具类型错配和仍未完成，不能冒用其他回执', () => {
  const s = startedTurn()
  const failure = (reason: string) => (e: unknown) =>
    e instanceof Fault &&
    e.code === 'TOOL_SEQUENCE' &&
    e.details.toolReason === reason &&
    e.details.confirmed === false
  assert.throws(() => s.packet(toolCall('completed')), failure('missing_start'))
  s.packet(toolCall('started'))
  assert.throws(() => s.packet(toolCall('completed', 'c1', 'shellToolCall')), failure('mismatched_type'))
  assert.throws(() => s.packet(result({})), failure('pending_calls'))
  s.packet(toolCall('completed'))
})

test('Cursor 重连和检查点恢复保留正文、工具回执、网页拒绝状态与去重用量', () => {
  const s = startedTurn()
  s.packet(assistant('之前'))
  s.packet(usage({}))
  s.packet(toolCall('started'))
  s.packet(webStart('fetch'))
  s.packet(webQuery('fetch', 1, 'w1'))
  for (const p of [reconnecting, retry, checkpoint, reconnected]) s.packet(p)
  assert.deepEqual(s.retries, [
    { attempt: 1, maxAttempts: undefined, args: 1 },
    { attempt: 1, maxAttempts: undefined, args: 1 }
  ])
  assert.equal(s.retryEnds(), 1)
  assert.equal(s.progress(), 0)
  assert.equal(s.saved(), '')
  assert.deepEqual(s.deltas, ['之前'])
  throwsCode(() => s.packet(result({})), 'TOOL_SEQUENCE')
  throwsCode(() => s.packet(toolCall('started')), 'TOOL_SEQUENCE')
  s.packet(toolCall('completed'))
  s.packet(webReply('fetch', 1))
  s.packet(webDone('fetch'))
  s.packet(usage({}))
  s.packet(assistant('之后'))
  s.packet(result({ usage: undefined }))
  s.finish()
  assert.deepEqual(s.deltas, ['之前', '之后'])
  assert.equal(s.usages.length, 1)
  assert.equal(s.saved(), 'session-1')
  throwsCode(() => s.packet(reconnecting), 'SESSION_MISMATCH')
})

test('Cursor 尚无输出或工具时可重试，已经开始的操作不允许从头重跑', () => {
  const restart = { ...retry, is_resume: false }
  const s = startedTurn()
  s.packet(reconnecting)
  s.packet(restart)
  s.packet(reconnected)
  s.packet(toolCall('started'))
  throwsCode(() => s.packet(restart), 'CURSOR_RETRY_BLOCKED')
  s.packet(toolCall('completed'))
  throwsCode(() => s.packet(restart), 'CURSOR_RETRY_BLOCKED')
  const visible = startedTurn()
  visible.packet(assistant('已有内容'))
  throwsCode(() => visible.packet(restart), 'CURSOR_RETRY_BLOCKED')
})

test('Cursor 只接受本轮回显之后的有效通知，检查点必须匹配，不能夹带执行请求', () => {
  const before = eventsSetup('检查')
  before.packet(init())
  throwsCode(() => before.packet(reconnecting), 'ECHO_MISMATCH')
  for (const p of [
    { ...retry, session_id: 'different' },
    { ...reconnecting, session_id: undefined }
  ])
    throwsCode(() => startedTurn().packet(p), 'SESSION_MISMATCH')
  for (const p of [
    { ...reconnecting, subtype: 'unknown' },
    { ...reconnecting, attempt: -1 },
    { ...reconnecting, endpoint_url: {} },
    { ...reconnected, tool_call: {} },
    { ...retry, is_resume: 'true' },
    { ...retry, attempt: 1.5 },
    checkpoint,
    { ...retry, subtype: 'unknown' },
    { ...retry, timestamp_ms: -1 }
  ])
    throwsCode(() => startedTurn().packet(p), 'STREAM_INVALID_EVENT')
  const s = startedTurn()
  s.packet(retry)
  throwsCode(() => s.packet({ ...checkpoint, attempt: 2 }), 'STREAM_INVALID_EVENT')
  throwsCode(() => s.packet({ ...checkpoint, checkpoint_turn_count: -1 }), 'STREAM_INVALID_EVENT')
  throwsCode(() => s.packet(result({})), 'CURSOR_RETRY_BLOCKED')
  throwsCode(() => s.finish(), 'CURSOR_RETRY_BLOCKED')
})

test('Cursor 连接重试报告当前次数，恢复连接时清除且不推断上限', () => {
  const s = startedTurn()
  s.packet(reconnecting)
  s.packet({ ...reconnecting, attempt: 2, timestamp_ms: 101 })
  assert.deepEqual(s.retries, [
    { attempt: 1, maxAttempts: undefined, args: 1 },
    { attempt: 2, maxAttempts: undefined, args: 1 }
  ])
  assert.equal(s.retryEnds(), 0)
  s.packet(reconnected)
  assert.equal(s.retryEnds(), 1)
  s.packet(reconnected)
  assert.equal(s.retryEnds(), 1)
  assert.deepEqual(
    s.retries.map((row) => row.attempt),
    [1, 2]
  )
  s.packet(result({}))
  s.finish()
})

test('Cursor 重试开始报告当前次数，检查点恢复只清除不重复计数', () => {
  const s = startedTurn()
  s.packet({ ...retry, attempt: 2 })
  assert.deepEqual(s.retries, [{ attempt: 2, maxAttempts: undefined, args: 1 }])
  assert.equal(s.retryEnds(), 0)
  s.packet({ ...checkpoint, attempt: 2 })
  assert.deepEqual(s.retries, [{ attempt: 2, maxAttempts: undefined, args: 1 }])
  assert.equal(s.retryEnds(), 1)
  s.packet(assistant('继续'))
  s.packet(result({}))
  s.finish()
  assert.deepEqual(s.deltas, ['继续'])
})

test('Cursor 从头重试报告次数，已有输出或工具后阻止且不报告', () => {
  const restart = { ...retry, is_resume: false }
  const ok = startedTurn()
  ok.packet(reconnecting)
  ok.packet(restart)
  assert.deepEqual(
    ok.retries.map((row) => row.attempt),
    [1, 1]
  )
  ok.packet(reconnected)
  assert.equal(ok.retryEnds(), 1)
  ok.packet(result({}))
  ok.finish()
  const tool = startedTurn()
  tool.packet(toolCall('started'))
  throwsCode(() => tool.packet(restart), 'CURSOR_RETRY_BLOCKED')
  assert.deepEqual(tool.retries, [])
  assert.equal(tool.retryEnds(), 0)
  const visible = startedTurn()
  visible.packet(assistant('已有内容'))
  throwsCode(() => visible.packet(restart), 'CURSOR_RETRY_BLOCKED')
  assert.deepEqual(visible.retries, [])
  assert.equal(visible.retryEnds(), 0)
})

test('Cursor 非法连接和重试包不报告次数也不清除', () => {
  const before = eventsSetup('检查')
  before.packet(init())
  throwsCode(() => before.packet(reconnecting), 'ECHO_MISMATCH')
  assert.deepEqual(before.retries, [])
  assert.equal(before.retryEnds(), 0)
  for (const p of [
    { ...reconnecting, session_id: 'different' },
    { ...reconnecting, subtype: 'unknown' },
    { ...reconnecting, attempt: 0 },
    { ...reconnecting, attempt: -1 },
    { ...reconnecting, attempt: 1.5 },
    { ...reconnecting, endpoint_url: {} },
    { ...reconnecting, extra: true },
    { ...reconnected, session_id: 'different' },
    { ...reconnected, tool_call: {} },
    { ...retry, session_id: 'different' },
    { ...retry, is_resume: 'true' },
    { ...retry, attempt: 0 },
    { ...retry, subtype: 'unknown' },
    { ...retry, extra: true },
    checkpoint
  ]) {
    const s = startedTurn()
    assert.throws(() => s.packet(p))
    assert.deepEqual(s.retries, [])
    assert.equal(s.retryEnds(), 0)
  }
  const pending = startedTurn()
  pending.packet(retry)
  assert.deepEqual(pending.retries, [{ attempt: 1, maxAttempts: undefined, args: 1 }])
  throwsCode(() => pending.packet({ ...checkpoint, attempt: 2 }), 'STREAM_INVALID_EVENT')
  throwsCode(() => pending.packet({ ...checkpoint, checkpoint_turn_count: -1 }), 'STREAM_INVALID_EVENT')
  assert.deepEqual(pending.retries, [{ attempt: 1, maxAttempts: undefined, args: 1 }])
  assert.equal(pending.retryEnds(), 0)
  throwsCode(() => pending.finish(), 'CURSOR_RETRY_BLOCKED')
  assert.equal(pending.retryEnds(), 0)
})

test('Cursor 重连后拒绝重放仍保持原有语义', () => {
  const s = startedTurn()
  const done = toolCall('completed')
  s.packet(toolCall('started'))
  s.packet(done)
  s.packet(reconnecting)
  s.packet(reconnected)
  s.packet(done)
  throwsCode(() => s.packet(done), 'TOOL_SEQUENCE')
  assert.deepEqual(s.retries, [{ attempt: 1, maxAttempts: undefined, args: 1 }])
  assert.equal(s.retryEnds(), 1)
  s.packet(result({}))
  s.finish()
})

test('cursorEvents：模型确认失败与坏会话标识都拒绝', () => {
  assert.throws(() => {
    const s = eventsSetup('任务说明', { confirm: () => false })
    s.packet(init())
  })
  assert.throws(() => {
    const s = eventsSetup('任务说明')
    s.packet(init('bad session!'))
  })
  assert.throws(() => {
    const s = eventsSetup('任务说明', { resume: 'session-9' })
    s.packet(init())
  })
})
test('cursorEvents：首条后必须回显同一用户文本', () => {
  for (const bad of [
    { type: 'assistant', message: { content: [] } },
    echo('别的文本'),
    { type: 'user', message: { role: 'assistant', content: [{ type: 'text', text: '任务说明' }] } },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '任务说明' },
          { type: 'text', text: '任务说明' }
        ]
      }
    }
  ]) {
    const s = eventsSetup('任务说明')
    s.packet(init())
    assert.throws(() => s.packet(bad))
  }
})
test('cursorEvents：会话串号、缺失转发记录与异常事件都中止', () => {
  const s = eventsSetup('任务说明')
  s.packet(init())
  s.packet(echo('任务说明'))
  assert.throws(() => s.packet({ ...init('session-2') }))
  assert.throws(() =>
    s.packet({
      type: 'usage',
      subtype: 'model_call',
      session_id: 'session-1',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
    })
  )
  assert.throws(() => s.packet(toolCall('started', 'c1', 'unknownToolCall')))
  s.packet(toolCall('started', 'c9'))
  assert.throws(() => s.packet(toolCall('started', 'c9')))
  assert.throws(() => s.packet(toolCall('completed', 'c9')), /没有对应的工作机调用/)
  assert.throws(() => s.packet(toolCall('completed', 'c1')))
  assert.throws(() =>
    s.packet({
      type: 'assistant',
      session_id: 'session-1',
      message: { content: [{ type: 'tool_use' }] }
    })
  )
  assert.throws(() => s.packet(result({ result: '' })))
  assert.throws(() => s.packet(result({ is_error: true })))
  assert.throws(() => s.packet(result({ subtype: 'error' })))
  assert.throws(() => s.packet({ type: 'unknown' }))
  assert.throws(() => s.finish())
})
test('cursorEvents：缺少启动记录的完成事件由回环拒绝', () => {
  const s = eventsSetup('任务说明', { receipts: [] })
  s.packet(init())
  s.packet(echo('任务说明'))
  s.packet(toolCall('started', 'c1'))
  assert.throws(() => s.packet(toolCall('completed', 'c1')), /没有对应的工作机调用/)
})
test('cursorEvents：未结束前调用 finish 报错，成功但仍有未完成调用时报错', () => {
  const a = eventsSetup('任务说明')
  a.packet(init())
  assert.throws(() => a.finish())
  const b = eventsSetup('任务说明')
  b.packet(init())
  b.packet(echo('任务说明'))
  b.packet(toolCall('started'))
  assert.throws(() => b.packet(result({})))
})
test('cursorEvents：CLI 拒绝的网页搜索与读取可完成且不消耗工作机回执', () => {
  const s = eventsSetup('任务说明', { receipts: [] })
  s.packet(init())
  s.packet(echo('任务说明'))
  rejectWeb(s, 'search', 'w1', 1)
  rejectWeb(s, 'fetch', 'w2', 2)
  s.packet(assistant('仅用已有知识'))
  s.packet(result({}))
  s.finish()
  assert.deepEqual(s.deltas, ['仅用已有知识'])
  assert.equal(s.saved(), 'session-1')
})
test('cursorEvents：网页拒绝可与已登记工具交错，回执仍逐条核对', () => {
  const s = eventsSetup('任务说明', {
    receipts: [
      { name: 'read', id: 'c1' },
      { name: 'grep', id: 'c2' }
    ]
  })
  s.packet(init())
  s.packet(echo('任务说明'))
  s.packet(toolCall('started', 'c1'))
  s.packet(webStart('search', 'w1'))
  s.packet(webStart('fetch', 'w2'))
  s.packet(webQuery('search', 11, 'w1'))
  s.packet(toolCall('completed', 'c1'))
  s.packet(webQuery('fetch', 12, 'w2'))
  s.packet(toolCall('started', 'c2', 'grepToolCall'))
  s.packet(webReply('fetch', 12))
  s.packet(webReply('search', 11))
  s.packet(webDone('fetch', 'w2'))
  s.packet(toolCall('completed', 'c2', 'grepToolCall'))
  s.packet(webDone('search', 'w1'))
  s.packet(result({}))
  s.finish()
  assert.equal(s.saved(), 'session-1')
})
test('cursorEvents：网页拒绝的错序、伪造、批准和未完成都中止', () => {
  const started = () => {
    const s = eventsSetup('任务说明', { receipts: [] })
    s.packet(init())
    s.packet(echo('任务说明'))
    return s
  }
  {
    const s = started()
    throwsCode(() => s.packet(webQuery('search', 1, 'w1')), 'TOOL_SEQUENCE', 'webSearch')
  }
  {
    const s = started()
    s.packet(webStart('search'))
    throwsCode(() => s.packet(webReply('search', 1)), 'TOOL_SEQUENCE', 'webSearch')
  }
  {
    const s = started()
    s.packet(webStart('search'))
    s.packet(webQuery('search', 1))
    throwsCode(() => s.packet(webDone('search')), 'TOOL_SEQUENCE', 'webSearch')
  }
  {
    const s = started()
    s.packet(webStart('search'))
    throwsCode(() => s.packet(result({})), 'TOOL_SEQUENCE')
    throwsCode(() => s.finish(), 'TOOL_SEQUENCE')
  }
  {
    const s = started()
    throwsCode(
      () => s.packet(webStart('search', 'w1', { session: 'session-2' })),
      'SESSION_MISMATCH',
      'webSearch'
    )
  }
  {
    const s = started()
    throwsCode(
      () => s.packet(webStart('search', 'w1', { toolCallId: 'other', outerId: 'w1' })),
      'TOOL_SEQUENCE',
      'webSearch'
    )
  }
  {
    const s = started()
    throwsCode(() => s.packet(webStart('search', 'w1', { outerId: '' })), 'TOOL_SEQUENCE', 'webSearch')
  }
  {
    const s = started()
    s.packet(webStart('fetch'))
    throwsCode(
      () => s.packet(webQuery('fetch', 4, 'w1', { skipApproval: true })),
      'CURSOR_INTERACTION_INVALID',
      'webFetch'
    )
  }
  {
    const s = started()
    s.packet(webStart('search'))
    throwsCode(() => s.packet(webQuery('fetch', 1, 'w1')), 'TOOL_SEQUENCE', 'webFetch')
  }
  {
    const s = started()
    s.packet(webStart('search'))
    throwsCode(
      () => s.packet(webQuery('search', 1, 'w1', { arg: 'different' })),
      'CURSOR_INTERACTION_INVALID',
      'webSearch'
    )
  }
  {
    const s = started()
    s.packet(webStart('search'))
    s.packet(webQuery('search', 1))
    throwsCode(() => s.packet(webReply('search', 9)), 'TOOL_SEQUENCE', 'webSearch')
  }
  {
    const s = started()
    s.packet(webStart('search'))
    s.packet(webQuery('search', 1))
    throwsCode(
      () => s.packet(webReply('search', 1, { approved: true })),
      'CURSOR_INTERACTION_INVALID',
      'webSearch'
    )
  }
  {
    const s = started()
    s.packet(webStart('search'))
    s.packet(webQuery('search', 1))
    throwsCode(
      () =>
        s.packet({
          ...webReply('search', 1),
          response: {
            id: 1,
            webSearchRequestResponse: { rejected: { reason: 'User Rejected' }, approved: {} }
          }
        }),
      'CURSOR_INTERACTION_INVALID',
      'webSearch'
    )
  }
  {
    const s = started()
    s.packet(webStart('fetch'))
    s.packet(webQuery('fetch', 3, 'w1'))
    s.packet(webReply('fetch', 3))
    throwsCode(
      () =>
        s.packet(
          webDone('fetch', 'w1', { result: { success: { url: 'https://example.invalid/page' } } })
        ),
      'CURSOR_TOOL_UNSUPPORTED',
      'webFetch'
    )
  }
  {
    const s = started()
    s.packet(webStart('search'))
    throwsCode(() => s.packet(webStart('search')), 'TOOL_SEQUENCE', 'webSearch')
  }
  {
    const s = started()
    throwsCode(
      () =>
        s.packet({
          type: 'tool_call',
          subtype: 'started',
          call_id: 'w1',
          session_id: 'session-1',
          tool_call: {
            webSearchToolCall: { args: { searchTerm: 'synthetic-term', toolCallId: 'w1' } },
            readToolCall: {},
            toolCallId: 'w1'
          }
        }),
      'CURSOR_TOOL_UNSUPPORTED',
      'other'
    )
  }
  {
    const s = started()
    throwsCode(
      () =>
        s.packet({
          type: 'interaction_query',
          subtype: 'request',
          query_type: 'askQuestionInteractionQuery',
          session_id: 'session-1',
          query: { id: 1, askQuestionInteractionQuery: {} }
        }),
      'CURSOR_INTERACTION_INVALID'
    )
  }
  {
    const s = started()
    s.packet(webStart('search'))
    s.packet(webQuery('search', 1))
    throwsCode(
      () =>
        s.packet({
          ...webQuery('search', 1),
          query: {
            id: 1,
            webSearchRequestQuery: { args: { searchTerm: 'synthetic-term', toolCallId: 'w1' } },
            webFetchRequestQuery: { args: { url: 'https://example.invalid/page', toolCallId: 'w1' } }
          }
        }),
      'CURSOR_INTERACTION_INVALID',
      'webSearch'
    )
  }
})
test('cursorEvents：异常改用固定错误码，工作机回执缺失仍走原异常', () => {
  throwsCode(() => {
    const s = eventsSetup('任务说明', { confirm: () => false })
    s.packet(init())
  }, 'MODEL_MISMATCH')
  throwsCode(() => {
    const s = eventsSetup('任务说明')
    s.packet(init('bad session!'))
  }, 'SESSION_MISMATCH')
  throwsCode(() => {
    const s = eventsSetup('任务说明')
    s.packet(init())
    s.packet(echo('别的文本'))
  }, 'ECHO_MISMATCH')
  const s = eventsSetup('任务说明')
  s.packet(init())
  s.packet(echo('任务说明'))
  throwsCode(() => s.packet({ ...init('session-2') }), 'SESSION_MISMATCH')
  throwsCode(
    () => s.packet(toolCall('started', 'c1', 'unknownToolCall')),
    'CURSOR_TOOL_UNSUPPORTED',
    'other'
  )
  s.packet(toolCall('started', 'c9'))
  throwsCode(() => s.packet(toolCall('started', 'c9')), 'TOOL_SEQUENCE')
  assert.throws(() => s.packet(toolCall('completed', 'c9')), /没有对应的工作机调用/)
  throwsCode(() => s.packet({ type: 'unknown' }), 'STREAM_INVALID_EVENT')
  throwsCode(() => s.packet(result({ result: '' })), 'TOOL_SEQUENCE')
  throwsCode(() => s.finish(), 'TOOL_SEQUENCE')
})

// 执行器编解码测试：需要本机已固定的 Cursor CLI。缺 CLI 时整组跳过。
const cliDir = join(process.env.LOCALAPPDATA ?? '', 'cursor-agent', 'versions', cursorProfile.version)
let pinned = false
let executors: string[] = []
try {
  if (existsSync(join(cliDir, 'index.js'))) {
    const inspected = inspectProfile(cliDir, cursorProfile)
    pinned = inspected.every((row) => row.valid)
    executors = inspected.find((row) => row.file === 'index.js')?.executors ?? []
  }
} catch {
  pinned = false
}
const cliOption = {
  skip: pinned ? false : '本机没有已固定的 Cursor CLI，跳过执行器测试',
  timeout: 120000
}

const forwarded = [
  'read',
  'redacted-read',
  'write',
  'delete',
  'ls',
  'grep',
  'shell',
  'shell-stream',
  'request-context',
  'mcp-state'
]

type Call = { name: string; op: string; args: Record<string, unknown> }
function respond(op: string, args: Record<string, unknown>): unknown {
  switch (op) {
    case 'fs.read':
      return args.path === 'missing.txt'
        ? { error: 'file_not_found', message: 'File does not exist: missing.txt' }
        : {
            sha256: 'a'.repeat(64),
            content: 'alpha\nbeta\ngamma',
            totalLines: 3,
            size: 17,
            truncated: false
          }
    case 'fs.write':
      return { lines: 3, size: 17 }
    case 'fs.delete':
      return { ok: true }
    case 'fs.list':
      return {
        entries: [
          { path: 'src', type: 'directory' },
          { path: 'README.md', type: 'file' },
          { path: 'src/app.ts', type: 'file' }
        ],
        truncated: false
      }
    case 'search':
      return {
        matches: [
          { path: 'src/app.ts', line: 1, text: 'alpha', context: false },
          { path: 'docs.md', line: 4, text: 'alpha beta', context: false }
        ],
        truncated: false
      }
    case 'shell':
      return String(args.command).includes('exit-3')
        ? { exitCode: 3, output: 'boom', durationMs: 7 }
        : { exitCode: 0, output: 'done', durationMs: 5 }
    default:
      return { error: 'failed', message: 'unexpected op ' + op }
  }
}
async function loopback(t: TestContext) {
  const calls: Call[] = []
  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const packet = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Call & { type: string }
      if (packet.type !== 'call') throw Error('unexpected packet')
      calls.push({ name: packet.name, op: packet.op, args: packet.args })
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(respond(packet.op, packet.args)))
    })().catch(() => {
      res.destroy()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.closeAllConnections())
  t.after(() => new Promise<void>((done) => server.close(() => done())))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('no port')
  return { calls, url: 'http://127.0.0.1:' + address.port + '/bridge' }
}

// 子进程驱动：覆盖 __bridgeStart，CLI 主流程与 connect 都不进入；post 走测试回环。
const driver = String.raw`
const FORWARD=['read','redacted-read','write','delete','ls','grep','shell','shell-stream','request-context','mcp-state']
const localCalls=Object.create(null)
const localStub={execute(){localCalls['ran']=(localCalls['ran']||0)+1;return 'LOCAL'}}
const fail=(name,e)=>{console.log(JSON.stringify({t:'fail',name,error:e&&e.message||String(e),stack:e&&e.stack||''}));process.exit(1)}
const deep=(a,b,name)=>{
 const same=(x,y)=>{
  if(x===y)return true
  if((typeof x==='number'||typeof x==='string')&&(typeof y==='number'||typeof y==='string'))return String(x)===String(y)
  if(typeof x!=='object'||!x||typeof y!=='object'||!y)return false
  if(Array.isArray(x)!==Array.isArray(y))return false
  const kx=Object.keys(x).sort(),ky=Object.keys(y).sort()
  if(kx.length!==ky.length||kx.some((k,i)=>k!==ky[i]))return false
  return kx.every(k=>same(x[k],y[k]))
 }
 if(!same(a,b))throw Error(name+' mismatch: '+safe(a)+' vs '+safe(b))
}
const safe=v=>JSON.stringify(v,(k,x)=>typeof x==='bigint'?String(x):x)
const roundtrip=(msg,type,name)=>{
 const bytes=msg.toBinary()
 const back=T[type].fromBinary(bytes)
 if(!back||!back.toBinary().length)throw Error(name+' not decodable')
 return back
}
const expect=(msg,type,name,expected)=>{
 const back=roundtrip(msg,type,name)
 deep(JSON.parse(safe(msg)),expected,name)
 deep(JSON.parse(safe(back)),expected,name+' decoded')
}
const take=(name)=>globalThis.__bridgeTake(name+'-executor',localStub)
const invoke=async(name,args)=>{const h=take(name);if(!h)throw Error('no handler '+name);return await h.execute(null,args)}
const ws=process.env.BRIDGE_FAKE_WS
async function main(){
 const names=JSON.parse(process.env.BRIDGE_EXECUTORS)
 if(names.length!==35)throw Error('executor count '+names.length)
 if(globalThis.__bridgeTake('read-executor',undefined)!==undefined)throw Error('optional take returned a handler')
 for(const full of names){
  const base=full.replace(/-executor$/,'')
  const handler=globalThis.__bridgeTake(full,localStub)
  if(!handler||typeof handler.execute!=='function')throw Error('no handler for '+full)
  if(!FORWARD.includes(base)){
   let threw=false
   try{await handler.execute(null,{})}catch{threw=true}
   if(!threw)throw Error('deny handler did not reject: '+full)
  }
 }
 if(Object.keys(localCalls).length)throw Error('local implementations ran: '+JSON.stringify(localCalls))
 console.log(JSON.stringify({t:'ok',name:'deny-set',count:names.length}))
 const ctx=await invoke('request-context',{})
 deep(JSON.parse(JSON.stringify(ctx)),{success:{requestContext:{rules:[],env:{osVersion:'win32',workspacePaths:[ws],shell:'powershell',sandboxEnabled:false,
  terminalsFolder:'',agentSharedNotesFolder:'',agentConversationNotesFolder:'',timeZone:'UTC',projectFolder:ws,agentTranscriptsFolder:'',
  sandboxNetworkExplicitAllowlist:[],processWorkingDirectory:ws,mountedAgentStores:[]},repositoryInfo:[],tools:[],gitRepos:[],projectLayouts:[],
  mcpInstructions:[],fileContents:{},customSubagents:[],agentSkills:[],precomputedHumanChanges:[],gitRepoInfoComplete:true,mcpInfoComplete:true,
  nonFileRules:[],rulesInfoComplete:true,envInfoComplete:true,repositoryInfoComplete:true,customSubagentsInfoComplete:true,
  agentSkillsInfoComplete:true,mcpFileSystemInfoComplete:true,gitStatusInfoComplete:true,disabledTeamRules:[],adminCommandDenylist:[]}}},'request-context')
 console.log(JSON.stringify({t:'ok',name:'request-context'}))
 const read=await invoke('read',{toolCallId:'c1',path:'file.txt'})
 expect(read,'ReadResult','read',{success:{path:'file.txt',content:'alpha\nbeta\ngamma',totalLines:3,fileSize:'17',truncated:false,rangeApplied:false,sha256:'a'.repeat(64)}})
 console.log(JSON.stringify({t:'ok',name:'read'}))
 const digest=await invoke('redacted-read',{toolCallId:'c2',path:'file.txt',digestOnly:true})
 expect(digest,'ReadResult','read-digest',{success:{path:'file.txt',content:'',totalLines:3,fileSize:'17',truncated:true,rangeApplied:false,sha256:'a'.repeat(64)}})
 console.log(JSON.stringify({t:'ok',name:'read-digest'}))
 const missing=await invoke('read',{toolCallId:'c3',path:'missing.txt'})
 const kind=Object.keys(JSON.parse(safe(missing)))[0]
 if(kind!=='fileNotFound'&&kind!=='error')throw Error('read failure case '+kind)
 expect(missing,'ReadResult','read-missing',{[kind]:{path:'missing.txt'}})
 console.log(JSON.stringify({t:'ok',name:'read-missing',case:kind}))
 const written=await invoke('write',{toolCallId:'w1',path:'new.txt',fileText:'x\ny\nz',returnFileContentAfterWrite:true})
 expect(written,'WriteResult','write',{success:{path:'new.txt',linesCreated:3,fileSize:'17',fileContentAfterWrite:'x\ny\nz'}})
 console.log(JSON.stringify({t:'ok',name:'write'}))
 let planThrew=false
 try{await invoke('write',{toolCallId:'w2',path:'p',planMode:true})}catch{planThrew=true}
 if(!planThrew)throw Error('plan-mode write did not throw')
 console.log(JSON.stringify({t:'ok',name:'write-plan'}))
 const removed=await invoke('delete',{toolCallId:'d1',path:'old.txt'})
 expect(removed,'DeleteResult','delete',{success:{path:'old.txt',deletedFile:'old.txt',fileSize:'0',prevContent:''}})
 console.log(JSON.stringify({t:'ok',name:'delete'}))
 let lsError=''
 try{
  const listed=await invoke('ls',{toolCallId:'l1',path:'.'})
  const lsBack=roundtrip(listed,'LsResult','ls')
  const top=lsBack.result.value.directoryTreeRoot
  const srcNode=top.childrenDirs[0]
  if(top.absPath!==require('node:path').win32.resolve(ws,'.')||!srcNode||
   srcNode.absPath!==require('node:path').win32.resolve(ws,'src')||top.numFiles!==1||
   top.childrenFiles[0].name!=='README.md'||srcNode.childrenFiles[0].name!=='app.ts')throw Error('ls fields '+safe(listed))
  console.log(JSON.stringify({t:'ok',name:'ls'}))
 }catch(e){throw Error('ls 编解码失败（cursor-hook 把普通对象推入 childrenFiles，序列化抛错，待主控修正）：'+e.message)}
 const grepped=await invoke('grep',{toolCallId:'g1',path:'.',pattern:'alpha'})
 const grepJson=JSON.parse(JSON.stringify(grepped))
 const file='./src/app.ts',other='./docs.md'
 deep(grepJson,{success:{pattern:'alpha',path:'.',outputMode:'content',workspaceResults:{[ws]:{content:{
  matches:[{file,matches:[{lineNumber:1,content:'alpha',contentTruncated:false,isContextLine:false}]},{file:other,matches:[{lineNumber:4,content:'alpha beta',contentTruncated:false,isContextLine:false}]}],
  totalLines:2,totalMatchedLines:2,clientTruncated:false,ripgrepTruncated:false}}}}},'grep content')
 roundtrip(grepped,'GrepResult','grep')
 console.log(JSON.stringify({t:'ok',name:'grep-content'}))
 const files=await invoke('grep',{toolCallId:'g2',outputMode:'files_with_matches',pattern:'alpha'})
 const filesJson=JSON.parse(JSON.stringify(files))
 const union=filesJson.success&&filesJson.success.workspaceResults[ws].files
 if(!union||union.totalFiles!==2||JSON.stringify(union.files)!==JSON.stringify([file,other]))throw Error('grep files fields')
 console.log(JSON.stringify({t:'ok',name:'grep-files'}))
 const counted=await invoke('grep',{toolCallId:'g3',outputMode:'count',pattern:'alpha'})
 const countJson=JSON.parse(JSON.stringify(counted))
 const cunion=countJson.success&&countJson.success.workspaceResults[ws].count
 if(!cunion||cunion.totalMatches!==2||cunion.totalFiles!==2||
  JSON.stringify(cunion.counts)!==JSON.stringify([{file,count:1},{file:other,count:1}]))throw Error('grep count fields')
 console.log(JSON.stringify({t:'ok',name:'grep-count'}))
 const shelled=await invoke('shell',{toolCallId:'s1',command:'echo done',workingDirectory:'sub'})
 const shellJson=JSON.parse(safe(shelled))
 if(!shellJson.success||shellJson.success.exitCode!==0||shellJson.success.stdout!=='done'||
  shellJson.success.executionTime!==5||shellJson.success.command!=='echo done'||shellJson.success.workingDirectory!=='sub')throw Error('shell fields '+safe(shelled))
 roundtrip(shelled,'ShellResult','shell')
 console.log(JSON.stringify({t:'ok',name:'shell'}))
 const failed=await invoke('shell',{toolCallId:'s2',command:'exit-3'})
 const failedJson=JSON.parse(safe(failed))
 if(!failedJson.failure||failedJson.failure.exitCode!==3||failedJson.failure.stdout!=='boom')throw Error('shell failure fields '+safe(failed))
 roundtrip(failed,'ShellResult','shell-fail')
 console.log(JSON.stringify({t:'ok',name:'shell-fail'}))
 const rejected=await invoke('shell',{toolCallId:'s3',command:'bg',isBackground:true})
 const rejectedJson=JSON.parse(safe(rejected))
 const rejectKey=Object.keys(rejectedJson)[0]
 if(rejectKey!=='rejected'&&rejectKey!=='spawnError')throw Error('shell reject case '+rejectKey)
 if(!rejectedJson[rejectKey].reason)throw Error('shell reject reason')
 roundtrip(rejected,'ShellResult','shell-rejected')
 console.log(JSON.stringify({t:'ok',name:'shell-rejected',case:rejectKey}))
 const stream=take('shell-stream')
 const chunks=[]
 for await(const ev of stream.execute(null,{toolCallId:'ss1',command:'echo done'}))chunks.push(ev)
 const kinds=chunks.map((ev)=>roundtrip(ev,'ShellStream','shell-stream').event.case)
 if(JSON.stringify(kinds)!==JSON.stringify(['start','stdout','exit']))throw Error('stream kinds '+kinds)
 if(chunks[0].event.value.command!=='echo done'||chunks[1].event.value.data!=='done'||
  chunks[2].event.value.code!==0||chunks[2].event.value.localExecutionTimeMs!==5)throw Error('stream fields')
 console.log(JSON.stringify({t:'ok',name:'shell-stream'}))
 const rejectedStream=take('shell-stream')
 const rejectedChunks=[]
 for await(const ev of rejectedStream.execute(null,{toolCallId:'ss2',command:'bg',isBackground:true}))rejectedChunks.push(ev)
 const rejectedKinds=rejectedChunks.map((ev)=>roundtrip(ev,'ShellStream','shell-stream').event.case)
 if(JSON.stringify(rejectedKinds)!==JSON.stringify(['start','rejected']))throw Error('rejected stream kinds '+rejectedKinds)
 if(!rejectedChunks[1].event.value.reason)throw Error('rejected stream reason')
 console.log(JSON.stringify({t:'ok',name:'shell-stream-rejected'}))
 const mcp=await invoke('mcp-state',{})
 const mcpJson=JSON.parse(JSON.stringify(mcp))
 deep(mcpJson,{success:{servers:[]}},'mcp-state')
 roundtrip(mcp,'McpStateExecResult','mcp-state')
 console.log(JSON.stringify({t:'ok',name:'mcp-state'}))
 if(Object.keys(localCalls).length)throw Error('local implementations ran: '+JSON.stringify(localCalls))
 console.log(JSON.stringify({t:'ok',name:'all'}))
 process.exit(0)
}
globalThis.__bridgeStart=(wr,start)=>{
 void start
 for(const id of Object.keys(wr.m).filter(id=>id.includes('proto/dist/generated/agent/v1/')))
  for(const v of Object.values(wr(id)))
   if(typeof v==='function'&&v.typeName)T[v.typeName.split('.').pop()]??=v
 if(!T.WriteResult||!T.RequestContext||!T.ShellStream)return fail('setup','proto types missing')
 root=process.env.BRIDGE_FAKE_WS
 windows=true
 void main().catch((e)=>fail('driver',e))
}
`

const expectedChecks = [
  'deny-set',
  'request-context',
  'read',
  'read-digest',
  'read-missing',
  'write',
  'write-plan',
  'delete',
  'ls',
  'grep-content',
  'grep-files',
  'grep-count',
  'shell',
  'shell-fail',
  'shell-rejected',
  'shell-stream',
  'shell-stream-rejected',
  'mcp-state',
  'all'
]

async function drive(t: TestContext, url: string) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-cursor-test-')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const script = join(dir, 'bridge.cjs')
  writeFileSync(script, preload(cliDir, cursorProfile, cursorHook + driver), { flag: 'wx', mode: 0o600 })
  const child = spawn(process.execPath, [join(cliDir, 'index.js')], {
    cwd: dir,
    stdio: 'pipe',
    windowsHide: true,
    shell: false,
    env: {
      SystemRoot: process.env.SystemRoot,
      NODE_OPTIONS:
        '--permission "--allow-fs-read=' +
        cliDir.replaceAll('\\', '/') +
        '" "--allow-fs-read=' +
        dir.replaceAll('\\', '/') +
        '" "--require=' +
        script.replaceAll('\\', '/') +
        '"',
      BRIDGE_CHANNEL: JSON.stringify({ url, challenge: 'challenge' }),
      BRIDGE_FAKE_WS: 'D:\\bridge-fake-ws',
      BRIDGE_EXECUTORS: JSON.stringify(executors)
    }
  })
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (part: string) => {
    out += part
  })
  child.stderr.resume()
  const timer = setTimeout(() => child.kill('SIGKILL'), 90000)
  const code = await once(child, 'close').then(([code]) => code)
  clearTimeout(timer)
  const lines = out
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>
      } catch {
        return { t: 'noise', line }
      }
    })
  return { code, lines }
}

test('执行器逐一接管：拒绝集不运行本机实现，转发结果可原生编解码', cliOption, async (t) => {
  assert.equal(executors.length, 35)
  const { url } = await loopback(t)
  const { code, lines } = await drive(t, url)
  assert.equal(code, 0)
  const ok = lines.filter((line) => line.t === 'ok')
  const names = ok.map((line) => line.name)
  for (const name of expectedChecks)
    assert.ok(names.includes(name), '缺少检查项 ' + name + ': ' + JSON.stringify(names))
  assert.ok(!lines.some((line) => line.t === 'fail'))
  const deny = ok.find((line) => line.name === 'deny-set')
  assert.equal(deny?.count, 35)
})
test('执行器请求只包含工作机操作，request-context 不含回环外的值', cliOption, async (t) => {
  const { url, calls } = await loopback(t)
  const { code } = await drive(t, url)
  assert.equal(code, 0)
  const ops = new Set(calls.map((call) => call.op))
  for (const op of ops)
    assert.ok(
      ['fs.read', 'fs.write', 'fs.delete', 'fs.list', 'search', 'shell', 'deny-background'].includes(op),
      '未知操作 ' + op
    )
  for (const call of calls) {
    assert.ok(typeof call.name === 'string' && call.name.length <= 80)
    assert.ok(Object.keys(call.args).every((key) => !/username|token|cookie/i.test(key)))
  }
  const shell = calls.find((call) => call.op === 'shell' && call.args.command === 'echo done')
  assert.ok(shell && shell.args.timeoutMs === 120000)
  assert.deepEqual(
    calls.filter((c) => c.op === 'deny-background').map((c) => c.args),
    [{}, {}]
  )
  assert.ok(!calls.some((c) => c.args.command === 'bg'))
})
