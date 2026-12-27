// Pi Chat 的聊天记录。使用 Pi 1.8 的会话格式并放在它的会话目录，Orca 才能列出和恢复。
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { imageSize, isImage, type Image } from '../core/input.ts'

type Packet = Record<string, unknown>
type Entry = Packet & { type: string; id: string; parentId: string | null }
export type Step = { tool: string; input: string; output: string }
export type Exchange = {
  source?: string
  user: string
  images: Image[]
  steps: Step[]
  assistant: string
  usageLimited?: true
  // 由哪个模型服务回答，取自 Pi 模型标识的前半段。
  provider: string
}

export const marker = 'orca-device-bridge'
const foreign = '这是本机 Pi 的会话，设备桥不会把它发给中心。请新建 Pi Chat。'
const broken = '聊天记录不完整或已损坏，请新建 Pi Chat。'
const maxFile = 256 * 1024 * 1024
// 早先图片只保留最近的一部分，长会话不会一直占用内存。
const keptImages = 8 * 1024 * 1024

const record = (x: unknown): x is Packet => !!x && typeof x === 'object' && !Array.isArray(x)

function placeFor(directory: string, cwd: string, id: string) {
  const folder = '--' + cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--'
  const time = new Date().toISOString().replace(/[:.]/g, '-')
  return join(directory, 'sessions', folder, time + '_' + id + '.jsonl')
}

function textOf(content: unknown) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => record(part) && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}

export class ChatLog {
  readonly id: string = randomUUID()
  readonly path: string
  readonly exchanges: Exchange[] = []
  model = ''
  effort = ''
  // 中心保存的 Codex 线程，以及其中已经包含的问答数。
  thread?: { id: string; seen: number; source?: string }
  // 无法写入时停止保存，聊天继续。
  failed = false
  private readonly header: Packet
  private readonly created?: (path: string) => void
  private persistent: boolean
  private saved = false
  private waiting: Entry[] = []
  private leaf: string | null = null
  private readonly ids = new Set<string>()
  private written = { provider: '', model: '', effort: '' }

  private constructor(
    { path, cwd, persistent }: { path?: string; cwd: string; persistent: boolean },
    header?: Packet,
    created?: (path: string) => void
  ) {
    if (typeof header?.id === 'string') this.id = header.id
    this.path = path ?? join(tmpdir(), marker, this.id + '.jsonl')
    this.persistent = persistent
    this.created = created
    this.header = header ?? {
      type: 'session',
      version: 3,
      id: this.id,
      timestamp: new Date().toISOString(),
      cwd
    }
  }

  // directory 为空时不保存，例如只读取模型列表。
  static create(cwd: string, directory?: string, created?: (path: string) => void) {
    const id = randomUUID()
    const log = new ChatLog(
      { cwd, persistent: !!directory, ...(directory && { path: placeFor(directory, cwd, id) }) },
      { type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd },
      created
    )
    log.append('custom', { customType: marker, data: { version: 1 } })
    return log
  }

  // created 在清除后重新写出这份记录时调用。
  static open(path: string, created?: (path: string) => void) {
    const { header, entries } = parse(path)
    const log = new ChatLog({ path, cwd: String(header.cwd), persistent: true }, header, created)
    log.saved = true
    log.replay(entries)
    return log
  }

  // 换到另一个目录继续时另存一份。两份记录不能共用中心的同一个线程。
  static fork(source: string, cwd: string, directory: string, created?: (path: string) => void) {
    const { entries } = parse(source)
    const id = randomUUID()
    const log = new ChatLog(
      { path: placeFor(directory, cwd, id), cwd, persistent: true },
      {
        type: 'session',
        version: 3,
        id,
        timestamp: new Date().toISOString(),
        cwd,
        parentSession: source
      },
      created
    )
    log.waiting = entries.map((entry) =>
      entry.type === 'custom' && entry.customType === marker ? { ...entry, data: { version: 1 } } : entry
    )
    log.replay(log.waiting)
    log.flush()
    return log
  }

  private replay(entries: Entry[]) {
    const byId = new Map(entries.map((entry) => [entry.id, entry]))
    for (const { id } of entries) this.ids.add(id)
    const chain: Entry[] = []
    let next = entries.at(-1)?.id ?? null
    this.leaf = next
    while (next !== null) {
      const entry = byId.get(next)
      if (!entry) throw Error(broken)
      byId.delete(next)
      chain.unshift(entry)
      next = entry.parentId
    }
    const calls = new Map<string, Step>()
    for (const entry of chain) {
      if (entry.type === 'model_change') {
        this.written.provider = String(entry.provider)
        this.written.model = String(entry.modelId)
        this.model = entry.provider + '/' + entry.modelId
      } else if (entry.type === 'thinking_level_change') {
        this.effort = this.written.effort = String(entry.thinkingLevel)
      } else if (entry.type === 'custom' && entry.customType === marker && record(entry.data)) {
        const { thread, source } = entry.data
        if (typeof thread === 'string')
          this.thread = { id: thread, seen: 0, ...(typeof source === 'string' && { source }) }
      } else if (entry.type === 'message' && record(entry.message)) this.recall(entry.message, calls)
    }
    // 上次没有任何结果就失败的消息，用户通常会重发，不重复带上。
    this.trim()
  }

  private recall(message: Packet, calls: Map<string, Step>) {
    if (message.role === 'user') {
      const content = Array.isArray(message.content) ? message.content : []
      this.exchanges.push({
        ...(typeof message.bridgeSource === 'string' && { source: message.bridgeSource }),
        user: textOf(message.content),
        images: content.filter(isImage).map(({ mimeType, data }) => ({ mimeType, data })),
        steps: [],
        assistant: '',
        provider: this.written.provider
      })
      return
    }
    const last = this.exchanges.at(-1)
    if (!last) return
    if (message.role === 'assistant') {
      last.assistant += textOf(message.content)
      for (const part of Array.isArray(message.content) ? message.content : [])
        if (record(part) && part.type === 'toolCall') {
          const args = record(part.arguments) ? part.arguments : {}
          const input = typeof args.command === 'string' ? args.command : ''
          calls.set(String(part.id), { tool: String(part.name), input, output: '' })
        }
      const stopped = message.stopReason === 'error' || message.stopReason === 'aborted'
      if (
        message.stopReason === 'error' &&
        last.provider === 'bridge-codex' &&
        message.usageLimited === true
      )
        last.usageLimited = true
      if (stopped && !last.usageLimited && !last.assistant && !last.steps.length) {
        this.exchanges.pop()
        return
      }
    } else if (message.role === 'toolResult') {
      const step = calls.get(String(message.toolCallId))
      if (step) last.steps.push({ ...step, output: textOf(message.content) })
    }
    if (
      this.thread &&
      last.source === this.thread.source &&
      last.provider === 'bridge-codex' &&
      (last.assistant || last.steps.length)
    )
      this.thread.seen = this.exchanges.length
  }

  private trim() {
    let room = keptImages
    for (const exchange of [...this.exchanges].reverse()) {
      room -= imageSize(exchange.images)
      if (room < 0) exchange.images = []
    }
  }

  private append(type: string, fields: Packet) {
    let id: string
    do id = randomUUID().slice(0, 8)
    while (this.ids.has(id))
    this.ids.add(id)
    const entry = { type, id, parentId: this.leaf, timestamp: new Date().toISOString(), ...fields }
    this.leaf = id
    this.waiting.push(entry)
  }

  // 首次写入时才建立文件，没有发过消息的窗口不留下空记录。
  private flush() {
    if (!this.persistent) {
      this.waiting = []
      return
    }
    const lines = this.waiting.map((entry) => JSON.stringify(entry) + '\n').join('')
    this.waiting = []
    try {
      if (!this.saved) {
        mkdirSync(dirname(this.path), { recursive: true })
        writeFileSync(this.path, JSON.stringify(this.header) + '\n' + lines, { flag: 'wx', mode: 0o600 })
        this.saved = true
        this.created?.(this.path)
      } else {
        // 用户删掉了这份记录，不能再写出缺少开头的文件。
        if (!existsSync(this.path)) throw Error()
        appendFileSync(this.path, lines)
      }
    } catch {
      this.failed = true
      this.persistent = false
    }
  }

  // 记录所选模型，并开始新的一轮。
  ask(user: string, images: Image[], model: string, effort = '', source?: string) {
    const slash = model.indexOf('/')
    const [provider, modelId] = [model.slice(0, slash), model.slice(slash + 1)]
    if (this.written.provider !== provider || this.written.model !== modelId)
      this.append('model_change', { provider, modelId })
    if (effort && this.written.effort !== effort)
      this.append('thinking_level_change', { thinkingLevel: effort })
    this.written = { provider, model: modelId, effort: effort || this.written.effort }
    this.model = model
    this.effort = effort
    this.append('message', {
      message: {
        role: 'user',
        ...(source && { bridgeSource: source }),
        content: [
          { type: 'text', text: user },
          ...images.map(({ mimeType, data }) => ({ type: 'image', mimeType, data }))
        ],
        timestamp: Date.now()
      }
    })
    this.exchanges.push({ user, images, steps: [], assistant: '', provider, ...(source && { source }) })
    this.trim()
    this.flush()
  }

  private answer(content: Packet[], stopReason: string, errorMessage?: string, usageLimited = false) {
    const { provider, model } = this.written
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    this.append('message', {
      message: {
        role: 'assistant',
        content,
        api: 'device-bridge',
        provider,
        model,
        usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
        stopReason,
        ...(usageLimited && { usageLimited: true }),
        timestamp: Date.now(),
        ...(errorMessage && { errorMessage })
      }
    })
  }

  // before 是调用工具之前、上一次记录之后的回答。
  step(before: string, step: Step, isError: boolean) {
    const last = this.exchanges.at(-1)
    if (!last) return
    last.steps.push(step)
    last.assistant += before
    const id = 'call_' + randomUUID().slice(0, 12)
    this.answer(
      [
        ...(before ? [{ type: 'text', text: before }] : []),
        {
          type: 'toolCall',
          id,
          name: step.tool,
          arguments: step.input ? { command: step.input } : {}
        }
      ],
      'toolUse'
    )
    this.append('message', {
      message: {
        role: 'toolResult',
        toolCallId: id,
        toolName: step.tool,
        content: [{ type: 'text', text: step.output }],
        isError,
        timestamp: Date.now()
      }
    })
    this.flush()
  }

  finish(text: string, stopReason: string, error?: string, usageLimited = false) {
    const last = this.exchanges.at(-1)
    if (!last) return
    last.assistant += text
    // 额度可能在首次输出之前耗尽，下一句“继续”仍需要这条原始任务。
    if (usageLimited) last.usageLimited = true
    this.answer(text ? [{ type: 'text', text }] : [], stopReason, error, usageLimited)
    this.flush()
    if (!last.assistant && !last.steps.length) {
      if (!usageLimited) this.exchanges.pop()
    } else if (this.thread && last.source === this.thread.source && last.provider === 'bridge-codex')
      this.thread.seen = this.exchanges.length
  }

  link(thread: string, source?: string) {
    if (this.thread?.id === thread && this.thread.source === source) return
    this.thread = { id: thread, seen: 0, ...(source && { source }) }
    this.append('custom', { customType: marker, data: { version: 1, thread, source } })
    this.flush()
  }

  rename(name: string) {
    this.append('session_info', { name })
    // 还没有消息时先记着，与第一条消息一起写入。
    if (this.saved) this.flush()
  }

  // 清除记录后窗口仍可使用，从空白开始重新记录。
  forget() {
    this.exchanges.length = 0
    this.thread = undefined
    this.leaf = null
    this.saved = false
    this.waiting = []
    this.written = { provider: '', model: '', effort: '' }
    this.append('custom', { customType: marker, data: { version: 1 } })
  }

  // 供 Orca 核对进度。内容以文件为准，不在内存里另存一份。
  entries(since?: string) {
    if (!this.saved || !this.persistent)
      return since === undefined ? { entries: [], leafId: null } : undefined
    const { entries } = parse(this.path)
    const from = since === undefined ? 0 : entries.findIndex(({ id }) => id === since) + 1
    if (since !== undefined && !from) return
    return { entries: entries.slice(from), leafId: this.leaf }
  }
}

function parse(path: string): { header: Packet; entries: Entry[] } {
  let lines: string[]
  try {
    if (!isAbsolute(path) || !path.endsWith('.jsonl') || statSync(path).size > maxFile) throw Error()
    lines = readFileSync(path, 'utf8').split('\n')
  } catch {
    throw Error('无法读取这份聊天记录，请新建 Pi Chat。')
  }
  const rows: Packet[] = []
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue
    try {
      const row: unknown = JSON.parse(line)
      if (!record(row)) throw Error()
      rows.push(row)
    } catch {
      // 上次写到一半时退出，只丢弃最后这一行，后续记录才能接着写。
      if (i < lines.length - 1) throw Error(broken)
      truncateSync(path, statSync(path).size - Buffer.byteLength(line))
    }
  }
  const [header, ...entries] = rows
  if (header?.type !== 'session' || typeof header.cwd !== 'string') throw Error(broken)
  if (!entries.some((entry) => entry.type === 'custom' && entry.customType === marker))
    throw Error(foreign)
  if (
    !entries.every(
      (entry): entry is Entry =>
        typeof entry.type === 'string' &&
        typeof entry.id === 'string' &&
        (entry.parentId === null || typeof entry.parentId === 'string')
    )
  )
    throw Error(broken)
  return { header, entries }
}

// 只看开头几行，不必读完整个文件。读取失败时抛出，由调用方处理。
export function isBridgeLog(path: string) {
  const file = openSync(path, 'r')
  try {
    const head = Buffer.alloc(4096)
    const text = head.toString('utf8', 0, readSync(file, head, 0, head.length, 0))
    return text.split('\n')[1]?.includes(JSON.stringify(marker)) === true
  } finally {
    closeSync(file)
  }
}

const clip = (text: string, max: number) =>
  text.length <= max ? text : text.slice(0, max) + ' [truncated]'

// 中心没有这段上下文时，把最近的问答随下一条消息带过去。从最近的开始放，放不下就停。
export function transcript(
  exchanges: readonly Exchange[],
  budget: number,
  options: { steps: boolean; size: (text: string) => number; expand?: (user: string) => string }
) {
  const { steps, size, expand = (user) => user } = options
  const head =
    'Earlier conversation in this chat, for context only.' +
    (steps ? ' Long results are shortened.\n' : ' Its tool results are not included.\n')
  let room = budget - size(head)
  const items: string[] = []
  for (const exchange of [...exchanges].reverse()) {
    const { assistant, images } = exchange
    const user = expand(exchange.user) + (images.length ? `\n[${images.length} image(s)]` : '')
    const full = {
      user: clip(user, steps ? 8000 : 2000),
      ...(exchange.usageLimited && {
        status:
          'Interrupted by quota. Verify completed work before continuing. Do not replay prior commands automatically. Subtasks may have stopped.'
      }),
      ...(steps &&
        exchange.steps.length && {
          tools: exchange.steps.slice(-20).map(({ tool, input, output }) => ({
            tool,
            input: clip(input, 1000),
            output: clip(output, 2000)
          }))
        }),
      assistant: clip(assistant, steps ? 12000 : 4000)
    }
    const { tools: _, ...brief } = full as typeof full & { tools?: unknown }
    const item = [full, brief].map((x) => JSON.stringify(x) + '\n').find((x) => size(x) <= room)
    if (!item) break
    room -= size(item)
    items.unshift(item)
  }
  return items.length ? head + items.join('') : ''
}
