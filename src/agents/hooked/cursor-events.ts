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
  const started = new Set<string>()
  let total: Counts | undefined
  return {
    packet(p: Packet) {
      if (!session) {
        if (
          p.type !== 'system' ||
          p.subtype !== 'init' ||
          !confirm(p.model) ||
          typeof p.session_id !== 'string' ||
          !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(p.session_id) ||
          (resume && resume !== p.session_id)
        )
          throw Error()
        session = p.session_id
        return
      }
      if (complete || (p.session_id !== undefined && p.session_id !== session)) throw Error()
      const content = record(p.message) ? p.message.content : undefined
      if (!user) {
        if (
          p.type !== 'user' ||
          !record(p.message) ||
          p.message.role !== 'user' ||
          !Array.isArray(content) ||
          content.length !== 1 ||
          content[0].type !== 'text' ||
          content[0].text.trim() !== input.text.trim()
        )
          throw Error()
        user = true
        return
      }
      if (p.type === 'thinking') return
      if (p.type === 'usage' && p.subtype === 'model_call') {
        if (typeof p.model_call_id !== 'string' || !p.model_call_id || p.model_call_id.length > 256)
          throw Error()
        const counts = textUsage(p.usage ?? p, 'cursor')
        if (counts) calls.set(p.model_call_id, counts)
        return
      }
      if (p.type === 'tool_call' && record(p.tool_call)) {
        const key = Object.keys(p.tool_call).find((k) => k.endsWith('ToolCall'))
        const names = key && operations.get(key)
        if (!names || typeof p.call_id !== 'string' || !p.call_id) throw Error()
        if (p.subtype === 'started' && !started.has(p.call_id)) {
          started.add(p.call_id)
          return
        }
        if (p.subtype !== 'completed' || !started.delete(p.call_id)) throw Error()
        channel.consume(names, p.call_id)
        return
      }
      if (p.type === 'assistant' && Array.isArray(content)) {
        for (const part of content) {
          if (!record(part) || part.type !== 'text' || typeof part.text !== 'string') throw Error()
          shown += part.text
          input.delta(part.text)
        }
        return
      }
      if (
        p.type === 'result' &&
        p.subtype === 'success' &&
        p.is_error === false &&
        typeof p.result === 'string' &&
        p.result.trim() &&
        !started.size
      ) {
        if (!shown.trim()) input.delta(p.result)
        total = textUsage(p.usage, 'cursor')
        complete = true
        return
      }
      throw Error()
    },
    finish() {
      if (!complete) throw Error()
      if (total) input.usage?.({ ...total, aggregate: true })
      else for (const usage of calls.values()) input.usage?.(usage)
      save(session)
    }
  }
}
