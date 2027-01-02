import { createHash } from 'node:crypto'
import { fault } from '../../core/diagnostics.ts'
import { textUsage, type Counts } from '../../core/meter.ts'
import { record, type Packet, type Input } from '../process-chat.ts'
import type { HookChannel } from './channel.ts'

const operations = new Map<string, string[]>([
  ['readToolCall', ['read']],
  ['readFileToolCall', ['read']],
  ['writeToolCall', ['write']],
  ['editToolCall', ['write']],
  ['editFileToolCall', ['write']],
  ['deleteToolCall', ['delete']],
  ['deleteFileToolCall', ['delete']],
  ['lsToolCall', ['ls']],
  ['listDirToolCall', ['ls']],
  ['grepToolCall', ['grep']],
  ['globToolCall', ['grep']],
  ['shellToolCall', ['shell']],
  ['runTerminalCommandToolCall', ['shell']]
])
const webTools = {
  webSearchToolCall: {
    tool: 'webSearch',
    query: 'webSearchRequestQuery',
    response: 'webSearchRequestResponse',
    arg: 'searchTerm'
  },
  webFetchToolCall: {
    tool: 'webFetch',
    query: 'webFetchRequestQuery',
    response: 'webFetchRequestResponse',
    arg: 'url'
  }
} as const
type WebKey = keyof typeof webTools
type WebTool = (typeof webTools)[WebKey]['tool']
type WebPhase = 'started' | 'queried' | 'responded'
type WebCall = { key: WebKey; phase: WebPhase; argument: string }
const toolKeys = (toolCall: Packet) => Object.keys(toolCall).filter((key) => key.endsWith('ToolCall'))
const webKey = (key: string): key is WebKey => Object.hasOwn(webTools, key)
const callId = (value: unknown) =>
  typeof value === 'string' && value.length <= 512 && value.trim() ? value : ''
const queryId = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff
    ? value
    : undefined
const onlyRejected = (value: unknown) =>
  record(value) &&
  Object.keys(value).length === 1 &&
  record(value.rejected) &&
  typeof value.rejected.reason === 'string'
const sameCall = (call: string, outer: unknown, inner: unknown) => outer === call && inner === call

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
function noticeFields(p: Packet, ...extra: string[]) {
  const allowed = ['type', 'subtype', 'session_id', 'timestamp_ms', ...extra]
  return (
    (p.timestamp_ms === undefined || count(p.timestamp_ms)) &&
    Object.keys(p).every((key) => allowed.includes(key))
  )
}

// 原生和文本协议共用同一套重连校验。保留已确认的工具回执，防止重复执行。
export function cursorRecovery(input: Pick<Input, 'retry' | 'retryEnd'>) {
  let resumeAttempt: number | undefined
  let retrying = false
  let generation = 0
  // 只报告事件里确认的次数，不推断上限；恢复前没有重试时不重复清除。
  const reportRetry = (attempt: number) => {
    retrying = true
    input.retry?.(attempt)
  }
  const clearRetry = () => {
    if (!retrying) return
    retrying = false
    input.retryEnd?.()
  }
  return {
    get generation() {
      return generation
    },
    notice(p: Packet, session: string, unsafeRestart: boolean) {
      if (resumeAttempt !== undefined && (p.type !== 'retry' || p.subtype !== 'resuming'))
        throw fault('CURSOR_RETRY_BLOCKED', { last: 'retry' })
      if (p.type === 'connection' || p.type === 'retry') {
        if (!session || p.session_id !== session) throw fault('SESSION_MISMATCH')
        if (p.type === 'connection') {
          if (p.subtype === 'reconnected' && noticeFields(p)) {
            generation++
            clearRetry()
            return true
          }
          if (
            p.subtype === 'reconnecting' &&
            count(p.attempt) &&
            p.attempt > 0 &&
            (p.endpoint_url === undefined || typeof p.endpoint_url === 'string') &&
            noticeFields(p, 'attempt', 'endpoint_url')
          ) {
            reportRetry(p.attempt)
            return true
          }
        } else if (count(p.attempt) && p.attempt > 0) {
          if (
            p.subtype === 'starting' &&
            typeof p.is_resume === 'boolean' &&
            noticeFields(p, 'attempt', 'is_resume')
          ) {
            // 从头生成可能用新编号重复调用工具。回环请求和 stdout 事件可能先后到达。
            if (!p.is_resume && unsafeRestart) throw fault('CURSOR_RETRY_BLOCKED', { last: 'retry' })
            if (p.is_resume) resumeAttempt = p.attempt
            reportRetry(p.attempt)
            return true
          }
          if (
            p.subtype === 'resuming' &&
            p.attempt === resumeAttempt &&
            count(p.checkpoint_turn_count) &&
            noticeFields(p, 'attempt', 'checkpoint_turn_count')
          ) {
            resumeAttempt = undefined
            generation++
            clearRetry()
            return true
          }
        }
        throw fault('STREAM_INVALID_EVENT', { last: p.type })
      }
      return false
    },
    finish() {
      if (resumeAttempt !== undefined) throw fault('CURSOR_RETRY_BLOCKED', { last: 'retry' })
    }
  }
}

export function cursorEvents(
  input: Input,
  channel: HookChannel,
  confirm: (model: unknown) => boolean,
  save: (id: string) => void,
  resume = ''
) {
  let session = '',
    user = false,
    complete = false,
    shown = ''
  const calls = new Map<string, Counts>()
  const started = new Map<string, string>()
  // 只在本轮内比较已验回执的完成通知。摘要不进入诊断，重连不重发工作机请求。
  const finished = new Map<string, { digest: string; generation: number }>()
  const web = new Map<string, WebCall>()
  const queries = new Map<number, string>()
  const seenCalls = new Set<string>()
  const seenQueries = new Set<number>()
  let total: Counts | undefined
  const pending = () => started.size + web.size
  const recovery = cursorRecovery(input)
  const peekTool = (p: Packet): WebTool | 'other' => {
    if (p.query_type === 'webSearchRequestQuery') return 'webSearch'
    if (p.query_type === 'webFetchRequestQuery') return 'webFetch'
    if (p.type === 'tool_call' && record(p.tool_call)) {
      const keys = toolKeys(p.tool_call)
      if (keys.length === 1 && webKey(keys[0])) return webTools[keys[0]].tool
    }
    return 'other'
  }
  function fail(code: Parameters<typeof fault>[0], tool: string = 'other', reason?: string): never {
    const toolReason =
      reason ??
      (code === 'CURSOR_INTERACTION_INVALID'
        ? 'invalid_query'
        : code === 'CURSOR_TOOL_UNSUPPORTED'
          ? 'unsupported'
          : undefined)
    throw fault(code, {
      tool,
      ...(toolReason && {
        stage: 'tool',
        toolPhase: 'invalid',
        toolReason,
        confirmed: false,
        toolSeq: undefined
      })
    })
  }
  function unfinished(): never {
    const key = web.values().next().value?.key
    fail(
      'TOOL_SEQUENCE',
      started.values().next().value ?? (key ? webTools[key].tool : 'other'),
      'pending_calls'
    )
  }
  return {
    packet(p: Packet) {
      if (!session) {
        if (p.type !== 'system' || p.subtype !== 'init' || !confirm(p.model)) fail('MODEL_MISMATCH')
        if (
          typeof p.session_id !== 'string' ||
          !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(p.session_id) ||
          (resume && resume !== p.session_id)
        )
          fail('SESSION_MISMATCH')
        session = p.session_id
        return
      }
      if (complete || (p.session_id !== undefined && p.session_id !== session))
        fail('SESSION_MISMATCH', peekTool(p))
      const content = record(p.message) ? p.message.content : undefined
      if (!user) {
        if (
          p.type !== 'user' ||
          !record(p.message) ||
          p.message.role !== 'user' ||
          !Array.isArray(content) ||
          content.length !== 1 ||
          !record(content[0]) ||
          content[0].type !== 'text' ||
          typeof content[0].text !== 'string' ||
          content[0].text.trim() !== input.text.trim()
        )
          fail('ECHO_MISMATCH')
        user = true
        return
      }
      if (recovery.notice(p, session, !!shown || !!seenCalls.size || channel.hasCursorCalls)) return
      if (p.type === 'thinking') {
        if (p.subtype === 'delta' && typeof p.text === 'string' && p.text.trim()) input.progress?.()
        return
      }
      if (p.type === 'usage' && p.subtype === 'model_call') {
        if (typeof p.model_call_id !== 'string' || !p.model_call_id || p.model_call_id.length > 256)
          throw fault('STREAM_INVALID_EVENT', { last: 'usage' })
        const counts = textUsage(p.usage ?? p, 'cursor')
        if (counts) calls.set(p.model_call_id, counts)
        return
      }
      if (p.type === 'interaction_query') {
        if (p.session_id !== session) fail('SESSION_MISMATCH')
        const kind =
          p.query_type === 'webSearchRequestQuery'
            ? 'webSearchToolCall'
            : p.query_type === 'webFetchRequestQuery'
              ? 'webFetchToolCall'
              : undefined
        if (!kind) fail('CURSOR_INTERACTION_INVALID')
        const spec = webTools[kind]
        if (p.subtype === 'request') {
          if (
            !record(p.query) ||
            (p.query.webSearchRequestQuery !== undefined && kind !== 'webSearchToolCall') ||
            (p.query.webFetchRequestQuery !== undefined && kind !== 'webFetchToolCall')
          )
            fail('CURSOR_INTERACTION_INVALID', spec.tool)
          const id = queryId(p.query.id)
          const body = p.query[spec.query]
          if (id === undefined || !record(body) || !record(body.args) || seenQueries.has(id))
            fail('CURSOR_INTERACTION_INVALID', spec.tool)
          if (kind === 'webFetchToolCall' && body.skipApproval !== false)
            fail('CURSOR_INTERACTION_INVALID', spec.tool)
          const target = callId(body.args.toolCallId)
          const current = web.get(target)
          if (!target || !current || current.key !== kind || current.phase !== 'started')
            fail(
              'TOOL_SEQUENCE',
              spec.tool,
              !target ? 'invalid_id' : !current ? 'missing_start' : 'invalid_phase'
            )
          if (body.args[spec.arg] !== current.argument) fail('CURSOR_INTERACTION_INVALID', spec.tool)
          current.phase = 'queried'
          queries.set(id, target)
          seenQueries.add(id)
          return
        }
        if (p.subtype === 'response') {
          if (
            !record(p.response) ||
            (p.response.webSearchRequestResponse !== undefined && kind !== 'webSearchToolCall') ||
            (p.response.webFetchRequestResponse !== undefined && kind !== 'webFetchToolCall')
          )
            fail('CURSOR_INTERACTION_INVALID', spec.tool)
          const id = queryId(p.response.id)
          const target = id === undefined ? undefined : queries.get(id)
          const current = target ? web.get(target) : undefined
          if (
            id === undefined ||
            !target ||
            !current ||
            current.key !== kind ||
            current.phase !== 'queried'
          )
            fail('TOOL_SEQUENCE', spec.tool, !target ? 'id_mismatch' : 'invalid_phase')
          if (!onlyRejected(p.response[spec.response])) fail('CURSOR_INTERACTION_INVALID', spec.tool)
          current.phase = 'responded'
          queries.delete(id)
          return
        }
        fail('CURSOR_INTERACTION_INVALID', spec.tool)
      }
      if (p.type === 'tool_call' && record(p.tool_call)) {
        const keys = toolKeys(p.tool_call)
        const key = keys.length === 1 ? keys[0] : ''
        const id = callId(p.call_id)
        if (!id)
          fail(
            'TOOL_SEQUENCE',
            key && webKey(key) ? webTools[key].tool : operations.get(key)?.[0],
            'invalid_id'
          )
        if (webKey(key)) {
          const spec = webTools[key]
          if (p.session_id !== session) fail('SESSION_MISMATCH', spec.tool)
          const body = p.tool_call[key]
          if (!record(body) || !record(body.args) || typeof body.args[spec.arg] !== 'string')
            fail('STREAM_INVALID_EVENT', spec.tool)
          if (!sameCall(id, p.tool_call.toolCallId, body.args.toolCallId))
            fail('TOOL_SEQUENCE', spec.tool, 'id_mismatch')
          if (p.subtype === 'started') {
            if (body.result !== undefined || seenCalls.has(id) || started.has(id) || web.has(id))
              fail('TOOL_SEQUENCE', spec.tool, seenCalls.has(id) ? 'duplicate_start' : 'invalid_phase')
            seenCalls.add(id)
            web.set(id, { key, phase: 'started', argument: body.args[spec.arg] as string })
            return
          }
          const current = web.get(id)
          if (
            p.subtype !== 'completed' ||
            !current ||
            current.key !== key ||
            current.argument !== body.args[spec.arg] ||
            current.phase !== 'responded'
          )
            fail(
              'TOOL_SEQUENCE',
              spec.tool,
              !current ? (seenCalls.has(id) ? 'duplicate_completion' : 'missing_start') : 'invalid_phase'
            )
          if (!onlyRejected(body.result)) fail('CURSOR_TOOL_UNSUPPORTED', spec.tool)
          web.delete(id)
          return
        }
        const names = key && operations.get(key)
        if (!names) fail('CURSOR_TOOL_UNSUPPORTED', 'other')
        const tool = names[0]
        if (p.subtype === 'started') {
          if (seenCalls.has(id)) fail('TOOL_SEQUENCE', tool, 'duplicate_start')
          seenCalls.add(id)
          started.set(id, tool)
          return
        }
        if (p.subtype !== 'completed') fail('TOOL_SEQUENCE', tool, 'invalid_phase')
        const digest = createHash('sha256').update(JSON.stringify(p)).digest('hex')
        const previous = finished.get(id)
        if (previous) {
          if (
            p.session_id === session &&
            previous.generation < recovery.generation &&
            previous.digest === digest
          ) {
            previous.generation = recovery.generation
            channel.replayed?.(tool)
            return
          }
          fail('TOOL_SEQUENCE', tool, 'duplicate_completion')
        }
        if (!started.has(id)) fail('TOOL_SEQUENCE', tool, 'missing_start')
        if (started.get(id) !== tool) fail('TOOL_SEQUENCE', tool, 'mismatched_type')
        const body = p.tool_call[key]
        channel.consume(names, id, record(body) && onlyRejected(body.result))
        finished.set(id, { digest, generation: recovery.generation })
        started.delete(id)
        return
      }
      if (p.type === 'assistant' && Array.isArray(content)) {
        for (const part of content) {
          if (!record(part) || part.type !== 'text' || typeof part.text !== 'string')
            fail('STREAM_INVALID_EVENT')
          shown += part.text
          input.delta(part.text)
        }
        return
      }
      if (p.type === 'result') {
        if (pending()) unfinished()
        if (
          p.subtype !== 'success' ||
          p.is_error !== false ||
          typeof p.result !== 'string' ||
          !p.result.trim()
        )
          fail('RESULT_MISSING')
        if (!shown.trim()) input.delta(p.result)
        total = textUsage(p.usage, 'cursor')
        complete = true
        return
      }
      fail('STREAM_INVALID_EVENT')
    },
    finish() {
      recovery.finish()
      if (pending()) unfinished()
      if (!complete) fail('RESULT_MISSING')
      if (total) input.usage?.({ ...total, aggregate: true })
      else for (const usage of calls.values()) input.usage?.(usage)
      save(session)
    }
  }
}
