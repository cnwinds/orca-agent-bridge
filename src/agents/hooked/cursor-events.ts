import { fault, type Trace } from '../../core/diagnostics.ts'
import { textUsage, type Counts } from '../../core/meter.ts'
import { retryCounts } from '../../core/response-wait.ts'
import type { RetryEvents } from '../types.ts'
import { record, type Input, type Packet } from '../process-chat.ts'
import type { HookChannel } from './channel.ts'

const operations = new Map([
  ['readToolCall', 'read'],
  ['readFileToolCall', 'read'],
  ['writeToolCall', 'write'],
  ['editToolCall', 'write'],
  ['editFileToolCall', 'write'],
  ['deleteToolCall', 'delete'],
  ['deleteFileToolCall', 'delete'],
  ['lsToolCall', 'ls'],
  ['listDirToolCall', 'ls'],
  ['grepToolCall', 'grep'],
  ['globToolCall', 'grep'],
  ['shellToolCall', 'shell'],
  ['runTerminalCommandToolCall', 'shell']
])
const webTools = new Map([
  ['webSearchToolCall', 'webSearch'],
  ['webFetchToolCall', 'webFetch']
])

// 重连和重试由 Cursor 自己完成。这里只把它明确报告的次数转给界面，不推断上限。
export function cursorRetry(input: RetryEvents, trace?: Trace) {
  return (p: Packet) => {
    if (p.type !== 'connection' && p.type !== 'retry') return false
    const recovered = p.subtype === 'reconnected' || p.subtype === 'resuming'
    if (recovered) input.retryEnd?.()
    else input.retry?.(...retryCounts(p.attempt, undefined))
    const connection = recovered ? String(p.subtype) : p.type === 'retry' ? 'retrying' : 'reconnecting'
    trace?.note({ connection })
    trace?.step(connection)
    return true
  }
}

type Options = {
  input: Input
  channel: Pick<HookChannel, 'confirm'>
  trace?: Trace
  // 核对 CLI 实际使用的模型。
  confirm: (model: unknown) => boolean
  // 会话建立后即可用这个编号续聊，本轮是否成功都不影响。
  opened: (id: string) => void
}

// 把 Cursor 的事件转成正文、进展和用量。无法识别的事件不影响本轮。
export function cursorEvents({ input, channel, trace, confirm, opened }: Options) {
  const retry = cursorRetry(input, trace)
  const calls = new Map<unknown, Counts>()
  let total: Counts | undefined
  let shown = false
  let complete = false

  function toolCompleted(id: unknown, call: Packet) {
    const key = Object.keys(call).find((name) => name.endsWith('ToolCall')) ?? ''
    const body = call[key]
    const rejected = record(body) && record(body.result) && record(body.result.rejected)
    const web = webTools.get(key)
    if (web && rejected)
      trace?.warn('WEB_DENIED', {
        tool: web,
        toolPhase: 'denied',
        toolReason: 'policy',
        stage: 'tool',
        stoppedBy: 'policy',
        canContinue: true,
        confirmed: false
      })
    // 联网工具已在配置中禁止。确实执行了说明隔离没有生效，只结束本轮。
    if (web && !rejected && !(record(body) && record(body.result) && body.result.error))
      throw fault('CURSOR_TOOL_UNSUPPORTED', {
        stage: 'tool',
        tool: web,
        toolPhase: 'invalid',
        toolReason: 'unsupported',
        confirmed: false
      })
    const name = operations.get(key)
    if (rejected) return
    if (name) channel.confirm(name, id)
    else
      trace?.warn('CURSOR_TOOL_UNSUPPORTED', {
        stage: 'tool',
        tool: web ?? 'other',
        toolPhase: 'completed',
        toolReason: 'unsupported',
        confirmed: false
      })
  }

  return {
    packet(p: Packet) {
      if (retry(p)) return
      const content = record(p.message) ? p.message.content : undefined
      if (p.type === 'system' && p.subtype === 'init') {
        if (!confirm(p.model)) throw fault('MODEL_MISMATCH')
        const id = p.session_id
        if (typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(id)) opened(id)
      } else if (p.type === 'thinking') {
        if (p.subtype === 'delta' && typeof p.text === 'string' && p.text.trim()) input.progress?.()
      } else if (p.type === 'usage' && p.subtype === 'model_call') {
        const counts = textUsage(p.usage ?? p, 'cursor')
        if (counts) calls.set(p.model_call_id, counts)
      } else if (p.type === 'tool_call') {
        if (p.subtype === 'completed' && record(p.tool_call)) toolCompleted(p.call_id, p.tool_call)
      } else if (p.type === 'assistant' && Array.isArray(content)) {
        for (const part of content) {
          if (!record(part) || part.type !== 'text' || typeof part.text !== 'string') continue
          if (part.text.trim()) shown = true
          input.delta(part.text)
        }
      } else if (p.type === 'result') {
        if (p.subtype !== 'success' || p.is_error === true) throw fault('RESULT_MISSING')
        if (!shown && typeof p.result === 'string') input.delta(p.result)
        total = textUsage(p.usage, 'cursor')
        complete = true
      }
    },
    finish() {
      if (!complete) throw fault('RESULT_MISSING')
      if (total) input.usage?.({ ...total, aggregate: true })
      else for (const usage of calls.values()) input.usage?.(usage)
    }
  }
}
