// Pi Chat 通过逐行 JSON RPC 调用。目录探测和 get_state 均不能占用中心会话。
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { supportsEffort, type BridgeModel } from '../core/models.ts'
import type { Provider } from '../protocol.ts'
import type { NativeEvent, NativeServer, NativeTarget } from './types.ts'

type Packet = Record<string, unknown>
const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const unavailable = '请在 Pi Chat 中重新选择中心已授权的模型和推理强度。'
const unknownModel =
  '中心没有向这台电脑开放所选模型。请运行 orca agent models --agent pi 查看可用的模型 ID。'
const invalidLaunch = '设备桥只支持新建 Pi Chat，不支持恢复会话或自定义工具。'

// 各服务的档位名称不完全相同，在 Pi 的七档里取含义一致的一项。
const synonyms: Record<string, string[]> = { off: ['off', 'none'], max: ['max', 'ultra'] }
const effortFor = (row: BridgeModel, level: unknown) =>
  typeof level === 'string' && levels.includes(level)
    ? (synonyms[level] ?? [level]).find((effort) => supportsEffort(row, effort))
    : undefined
const levelOf = (row: BridgeModel, effort?: string) =>
  effort ? levels.find((level) => effortFor(row, level) === effort) : undefined

function modelInfo(row: BridgeModel) {
  const i = row.model.indexOf('/')
  const provider = row.model.slice(0, i)
  const id = row.model.slice(i + 1)
  const thinkingLevelMap = Object.fromEntries(
    levels.map((level) => [level, effortFor(row, level) ? level : null])
  )
  return {
    provider,
    id,
    name: row.displayName,
    input: ['text'],
    reasoning: levels.some((level) => effortFor(row, level)),
    thinkingLevelMap
  }
}

// Orca 注入的扩展和说明文件只在原生 Pi 进程中有意义。绝不读取、执行或转发这些路径。
function options(args: string[]) {
  const values = new Map<string, string>()
  let catalog = false
  let noTools = false
  for (let i = args[0] === '--mode' && args[1] === 'rpc' ? 2 : 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--no-session') {
      catalog = true
      continue
    }
    if (arg === '--no-tools' || arg === '--no-mcp') {
      noTools = true
      continue
    }
    const equal = arg.indexOf('=')
    const key = equal < 0 ? arg : arg.slice(0, equal)
    const value = equal < 0 ? args[++i] : arg.slice(equal + 1)
    if (!value || value.startsWith('-')) return
    if (['--extension', '--append-system-prompt', '--skill'].includes(key)) continue
    const name = key === '-m' ? '--model' : key
    if (!['--provider', '--model', '--thinking'].includes(name) || values.has(name)) return
    values.set(name, value)
  }
  if (noTools && !catalog) return
  const provider = values.get('--provider')
  const model = values.get('--model')
  if (provider && (!model || provider.includes('/'))) return
  return { catalog, model: provider ? provider + '/' + model : model, effort: values.get('--thinking') }
}

type Exchange = { user: string; assistant: string }
const promptLimit = 24000
const clip = (text: string, max: number) =>
  text.length <= max ? text : text.slice(0, max) + ' [truncated]'

// 换用另一个服务或会话意外结束后，新会话看不到之前的对话，把最近的问答随首条消息带过去。
function withHistory(history: Exchange[], text: string) {
  const head =
    'Earlier conversation in this chat, for context only. Its tool results are not included.\n'
  const tail = '\nCurrent message:\n' + text
  let budget = Math.min(12000, promptLimit - head.length - tail.length)
  const items: string[] = []
  for (const { user, assistant } of [...history].reverse()) {
    const item = JSON.stringify({ user: clip(user, 2000), assistant: clip(assistant, 4000) }) + '\n'
    if (item.length > budget) break
    budget -= item.length
    items.unshift(item)
  }
  return items.length ? head + items.join('') + tail : text
}

type Turn = {
  prompt: string
  cancelling: boolean
  sent: boolean
  text: string
  stamp: number
  tools: Map<string, string>
}

export function createPiServer(
  target: NativeTarget,
  write: (packet: Packet) => void,
  launch: string[] = []
): NativeServer {
  // Orca 对 Pi 原生界面仅支持 Full Access。实际工具权限始终由工作机授权决定。
  const opts = options(launch)
  const { catalog, find, route } = target
  const rows = catalog.data
  const models = rows.map(modelInfo)
  const selected = opts?.model === undefined ? catalog.model : find(opts.model)
  const defaultEffort = (row: BridgeModel) =>
    row.model === catalog.model
      ? (catalog.effort ?? row.defaultReasoningEffort)
      : row.defaultReasoningEffort
  let row = rows.find((row) => row.model === selected)
  let effort = row && (opts?.effort ? effortFor(row, opts.effort) : defaultEffort(row))
  const invalid = !opts
    ? invalidLaunch
    : !row && opts.model
      ? unknownModel
      : !row || (opts.effort && !effort)
        ? unavailable
        : ''
  const sessionId = randomUUID()
  // Orca 需要绝对路径来标识此次连接。会话是临时的，不创建或修改任何 Pi 历史文件。
  const sessionFile = join(tmpdir(), 'orca-device-bridge', sessionId + '.jsonl')
  let turn: Turn | undefined
  const history: Exchange[] = []
  let owner: Provider | undefined
  let owned = false
  let closed = false

  function reply(p: Packet, data: unknown = {}, error = '') {
    if (!closed)
      write({
        type: 'response',
        command: p.type,
        ...(p.id !== undefined && { id: p.id }),
        ...(error ? { success: false, error } : { success: true, data })
      })
  }

  function finish(t: Turn, result: string, error = '') {
    turn = undefined
    if (t.text || result) history.push({ user: t.prompt, assistant: result || t.text })
    if (history.length > 12) history.shift()
    const stopReason = t.cancelling ? 'aborted' : error ? 'error' : 'stop'
    write({
      type: 'message_end',
      message: {
        role: 'assistant',
        timestamp: t.stamp,
        content: t.cancelling ? t.text : result || t.text,
        stopReason,
        ...(stopReason === 'error' && { errorMessage: error.slice(0, 1000) })
      }
    })
    write({ type: 'turn_end' })
    write({ type: 'agent_end' })
    write({ type: 'agent_settled', aborted: t.cancelling })
  }

  function close() {
    if (closed) return
    closed = true
    turn = undefined
    if (owned) target.stop()
  }

  function event(e: NativeEvent) {
    if (closed) return
    const t = turn
    if (e.type === 'closed') {
      if (t) finish(t, '', e.text || '设备桥会话已关闭。')
      return close()
    }
    if (e.type === 'lost') {
      owned = false
      owner = undefined
      if (t) finish(t, '', e.text || '中心会话已结束，请重新发送。')
      return
    }
    if (!t) return
    if (e.type === 'complete') return finish(t, e.text)
    if (e.type === 'failure') return finish(t, '', e.text || '中心模型请求失败。')
    if (t.cancelling) return
    if (e.type === 'delta' && e.text) {
      if (t.text.length + e.text.length > 1024 * 1024) {
        finish(t, '', '回复过长，已关闭设备桥会话。')
        return close()
      }
      if (!t.text)
        write({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: t.stamp } })
      t.text += e.text
      write({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: e.text }
      })
    } else if (e.type === 'command') {
      let id = t.tools.get(e.id)
      if (!id) {
        id = randomUUID()
        t.tools.set(e.id, id)
        write({
          type: 'tool_execution_start',
          toolCallId: id,
          toolName: 'bash',
          args: { command: e.text, cwd: e.cwd }
        })
      }
      if (e.status !== 'inProgress') {
        t.tools.delete(e.id)
        const text = e.output ?? (e.status === 'declined' ? '已拒绝执行。' : '')
        write({
          type: 'tool_execution_end',
          toolCallId: id,
          toolName: 'bash',
          isError: e.status !== 'completed',
          result: { content: [{ type: 'text', text }] }
        })
      }
    } else if (e.type === 'tool' && e.text) {
      write({
        type: 'tool_execution_end',
        toolName: '工作机',
        toolCallId: randomUUID(),
        result: { content: [{ type: 'text', text: e.text.slice(0, 2600) }] }
      })
    }
  }

  async function run(t: Turn, model: string, level?: string) {
    let opening = false
    try {
      const actual = route(model)
      if (!actual) throw Error(unavailable)
      let text = t.prompt
      if (!owned || owner !== actual.agent) {
        opening = owned = true
        const ready = await target.open(actual.model, actual.agent)
        if (t !== turn) return
        opening = false
        owner = actual.agent
        if (ready.model !== actual.model) {
          finish(t, '', unavailable)
          return close()
        }
        if (t.cancelling) return finish(t, '')
        text = withHistory(history, text)
      }
      await target.send(text, level, actual.model)
      if (t !== turn) return
      t.sent = true
      if (t.cancelling) target.cancel()
    } catch (e) {
      if (t !== turn) return
      // 会话数已达上限等原因会使 open 失败。保留 RPC，供 Orca 结算后在此窗口重试。
      if (opening) {
        owned = false
        owner = undefined
      }
      const known = e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)
      finish(t, '', known ? e.message : '设备桥未能发送，请检查中心连接和项目授权。')
    }
  }
  function receive(input: unknown) {
    if (closed || !input || typeof input !== 'object' || Array.isArray(input)) return
    const p = input as Packet
    if (typeof p.type !== 'string' || (p.id !== undefined && typeof p.id !== 'string')) return
    if (invalid || !row || !opts) return reply(p, {}, invalid || unavailable)
    switch (p.type) {
      case 'get_state':
        return reply(p, {
          sessionId,
          sessionFile,
          model: models[rows.indexOf(row)],
          thinkingLevel: levelOf(row, effort),
          isStreaming: !!turn,
          isCompacting: false,
          autoCompactionEnabled: false,
          pendingMessageCount: 0
        })
      case 'get_available_models':
        return reply(p, { models })
      case 'get_commands':
        return reply(p, { commands: [] })
      case 'get_entries':
        return reply(p, { entries: [], leafId: null })
      case 'get_session_stats':
        return reply(p, { sessionId, sessionFile })
    }
    if (opts.catalog) return reply(p, {}, '模型探测不能启动 Pi 会话。')
    if (p.type === 'abort') {
      if (turn && !turn.cancelling) {
        turn.cancelling = true
        if (turn.sent) target.cancel()
      }
      return reply(p)
    }
    if (turn) return reply(p, {}, '请等当前 Pi 请求完成后再操作。')
    if (p.type === 'set_model') {
      const model = find(p.provider + '/' + p.modelId)
      const index = rows.findIndex((row) => row.model === model)
      if (index < 0) return reply(p, {}, unavailable)
      if (row !== rows[index]) {
        row = rows[index]
        effort = defaultEffort(row)
      }
      return reply(p, models[index])
    }
    if (p.type === 'set_thinking_level') {
      const next = effortFor(row, p.level)
      if (!next) return reply(p, {}, unavailable)
      effort = next
      return reply(p)
    }
    if (p.type !== 'prompt') return reply(p, {}, '设备桥不支持此 Pi 操作。')
    if (
      typeof p.message !== 'string' ||
      !p.message.trim() ||
      p.message.length > promptLimit ||
      (p.images !== undefined && (!Array.isArray(p.images) || p.images.length !== 0))
    ) {
      return reply(p, {}, '设备桥仅支持 1 至 24000 字符的纯文本。')
    }
    // Pi 无 id 的 prompt 依靠 agent_start 和用户回显确认接收。先确认，再接收中心的同步事件。
    const stamp = Date.now()
    const t: Turn = {
      prompt: p.message,
      stamp,
      sent: false,
      cancelling: false,
      text: '',
      tools: new Map()
    }
    turn = t
    write({ type: 'agent_start' })
    write({ type: 'message_end', message: { role: 'user', content: p.message, timestamp: stamp } })
    reply(p, { disposition: 'started' })
    void run(t, row.model, effort)
  }
  return { receive, event, close }
}
