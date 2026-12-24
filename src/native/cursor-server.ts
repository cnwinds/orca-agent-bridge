import { randomUUID } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import { supportsEffort, type BridgeModel } from '../core/models.ts'
import { windowModels } from './model-labels.ts'
import type { NativeEvent, NativeServer, NativeTarget } from './types.ts'

type Id = string | number
type Packet = Record<string, unknown>
type Turn = {
  id: Id
  state: 'opening' | 'sending' | 'accepted'
  cancelled: boolean
  text: string
  tools: Set<string>
}

function record(value: unknown): value is Packet {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(blocks: unknown) {
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > 256) return
  const parts: string[] = []
  for (const b of blocks) {
    if (!record(b) || b.type !== 'text' || typeof b.text !== 'string') return
    parts.push(b.text)
  }
  const text = parts.join('\n')
  if (text.trim() && text.length <= 24000) return text
}

function sameProject(workspace: string, cwd: unknown) {
  return (
    typeof cwd === 'string' &&
    isAbsolute(cwd) &&
    !/^[\\/]{2}|[\x00-\x1f]/.test(cwd) &&
    relative(workspace, cwd) === ''
  )
}

// Orca 的 Cursor 探测调用 cursor/list_available_models；进入对话后模型与强度分别写入。
// 仅在第一条有效消息到达时占用工作机授权。目录、登录和会话元数据都不发送到中心。
export function createCursorServer(
  target: NativeTarget,
  write: (p: unknown) => void,
  _launchFull: boolean,
  launch?: string[]
): NativeServer {
  const rows = windowModels('cursor', target.catalog, target.model)
  const validLaunch =
    !launch ||
    !launch.length ||
    (launch.length === 1 && launch[0] === 'acp') ||
    (launch.length === 2 && launch[0] === '--disable-auto-update' && launch[1] === 'acp')
  const preferred = (row: BridgeModel) => {
    const saved = target.catalog?.model === row.model ? target.catalog.effort : undefined
    if (supportsEffort(row, saved)) return saved
    if (supportsEffort(row, row.defaultReasoningEffort)) return row.defaultReasoningEffort
    return row.supportedReasoningEfforts[0]?.reasoningEffort
  }
  const effortMenu = (row: BridgeModel, currentValue = preferred(row)) =>
    currentValue
      ? [
          {
            id: 'effort',
            category: 'thought_level',
            type: 'select',
            name: 'Reasoning effort',
            currentValue,
            options: row.supportedReasoningEfforts.map(({ reasoningEffort }) => ({
              value: reasoningEffort,
              name: reasoningEffort
            }))
          }
        ]
      : []
  let selected = rows.find((r) => r.model === target.catalog?.model) ?? rows[0]
  let effort = selected ? preferred(selected) : undefined
  const configOptions = () => [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      name: 'Model',
      currentValue: selected.model,
      options: rows.map((r) => ({ value: r.model, name: r.displayName }))
    },
    ...effortMenu(selected, effort)
  ]

  let initialized = false
  let closed = false
  let attached = false
  let sessionId = ''
  let validProject = false
  let turn: Turn | undefined
  const reply = (id: Id, result: Packet) => {
    if (!closed) write({ jsonrpc: '2.0', id, result })
  }
  const error = (id: Id, message: string, code = -32602) => {
    if (!closed) write({ jsonrpc: '2.0', id, error: { code, message: message.slice(0, 1000) } })
  }
  const reject = (id: Id, message: string) => {
    target.rejected?.(message)
    error(id, message)
  }
  const update = (body: Packet) => {
    if (!closed) write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: body } })
  }
  function finish(t: Turn, failure?: string) {
    if (turn !== t) return
    turn = undefined
    if (failure && !t.cancelled) error(t.id, failure, -32000)
    else reply(t.id, { stopReason: t.cancelled ? 'cancelled' : 'end_turn' })
  }
  function end(reason: string, release: boolean) {
    if (closed) return
    if (turn) finish(turn, reason)
    closed = true
    if (release && attached) target.stop()
  }
  async function prompt(id: Id, text: string) {
    const t: Turn = { id, state: 'opening', cancelled: false, text: '', tools: new Set() }
    turn = t
    try {
      if (!attached) {
        attached = true
        const opened = await target.open(selected.model, 'cursor')
        if (closed || turn !== t) return
        if (opened.model !== selected.model)
          return end('中心返回了不同的 Cursor 模型，请重新授权。', true)
      }
      if (t.cancelled) return finish(t)
      t.state = 'sending'
      await target.send(text, effort, selected.model)
      // 工作机在发送前异步核对项目，此时 cancel 可能早于 Conversation 进入 busy。
      if (turn !== t || closed) return
      t.state = 'accepted'
      if (t.cancelled) target.cancel()
    } catch {
      if (closed || turn !== t) return
      if (t.state === 'opening') attached = false
      finish(t, 'Cursor 请求失败，请检查工作机项目、设备桥授权和中心连接。')
    }
  }
  function receive(packet: unknown) {
    if (closed || !record(packet) || packet.jsonrpc !== '2.0') return
    const { method, id } = packet
    const p = record(packet.params) ? packet.params : {}
    if (method === 'session/cancel' && id === undefined) {
      if (sessionId && p.sessionId === sessionId && turn && !turn.cancelled) {
        turn.cancelled = true
        if (turn.state === 'accepted') target.cancel()
      }
      return
    }
    if (typeof id !== 'string' && typeof id !== 'number') return
    if (method === 'initialize') {
      if (initialized || !validLaunch || !selected || p.protocolVersion !== 1)
        return error(id, 'Cursor 不可用，请核对启动命令、授权和模型。', -32600)
      initialized = true
      return reply(id, {
        protocolVersion: 1,
        agentInfo: {
          name: 'orca-agent-bridge',
          title: '个人设备桥 · Cursor',
          version: '2026.12.04-3564be9'
        },
        agentCapabilities: { sessionCapabilities: { list: {}, close: {} } },
        authMethods: []
      })
    }
    if (!initialized) return error(id, '请先初始化设备桥。', -32600)
    if (method === 'cursor/list_available_models') {
      return reply(id, {
        models: rows.map((r) => ({ value: r.model, name: r.displayName, configOptions: effortMenu(r) }))
      })
    }
    if (method === 'session/list') return reply(id, { sessions: [] })
    if (method === 'session/new') {
      if (sessionId || typeof p.cwd !== 'string') return error(id, '此连接仅支持新建一次会话。')
      validProject =
        sameProject(target.workspace, p.cwd) &&
        (p.additionalDirectories == null ||
          (Array.isArray(p.additionalDirectories) && !p.additionalDirectories.length))
      sessionId = randomUUID()
      return reply(id, { sessionId, configOptions: configOptions() })
    }
    if (!sessionId || p.sessionId !== sessionId)
      return error(id, '仅支持当前新建的 Cursor 会话。', -32002)
    if (method === 'session/close') {
      reply(id, {})
      return end('Cursor 会话已结束。', true)
    }
    if (turn) return error(id, '请等待当前任务完成或先停止本轮。')
    // Cursor 在 Ask 和 Full Access 下使用相同的启动参数。只由设备桥授权决定工作机权限。
    if (method === 'session/set_config_option' || method === 'session/set_model') {
      const legacy = method === 'session/set_model'
      if (legacy || p.configId === 'model') {
        const next = rows.find((r) => r.model === (legacy ? p.modelId : p.value))
        if (!next) return reject(id, '请选择中心授权的 Cursor 模型。')
        if (next !== selected) {
          selected = next
          effort = preferred(next)
        }
      } else if (p.configId === 'effort' && supportsEffort(selected, p.value)) {
        effort = p.value
      } else return reject(id, '当前 Cursor 模型不支持此配置。')
      return reply(id, legacy ? {} : { configOptions: configOptions() })
    }
    if (method === 'session/prompt') {
      if (!validProject) return reject(id, '请在设备桥授权的项目新建 Cursor Chat，不能添加额外目录。')
      const text = textOf(p.prompt)
      if (!text) return reject(id, '设备桥仅支持 1 至 24000 字符的纯文本消息。')
      return void prompt(id, text)
    }
    return error(id, '设备桥不支持此 Cursor 方法。', -32601)
  }

  function event(e: NativeEvent) {
    if (closed) return
    if (e.type === 'closed') return end(e.text || '设备桥已断开。', false)
    const t = turn
    if (!t || t.state === 'opening') return
    if (e.type === 'failure') return finish(t, e.text || 'Cursor 请求失败。')
    if (e.type === 'delta' || e.type === 'complete') {
      const text =
        e.type === 'delta' ? e.text : e.text.startsWith(t.text) ? e.text.slice(t.text.length) : ''
      if (!t.cancelled && text) {
        if (t.text.length + text.length > 1024 * 1024) return end('本轮回复过长，已结束会话。', true)
        t.text += text
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
      }
      if (e.type === 'complete') finish(t)
      return
    }
    if (t.cancelled) return
    if (e.type === 'command') {
      const first = !t.tools.has(e.id)
      t.tools.add(e.id)
      const running = e.status === 'inProgress'
      return update({
        sessionUpdate: first ? 'tool_call' : 'tool_call_update',
        toolCallId: e.id,
        title: e.text,
        name: 'run_command',
        kind: 'execute',
        rawInput: { command: e.text, cwd: e.cwd },
        status: running ? 'in_progress' : e.status === 'completed' ? 'completed' : 'failed',
        ...(!running && {
          rawOutput: { exitCode: e.exitCode, durationMs: e.durationMs },
          content: [{ type: 'content', content: { type: 'text', text: e.output ?? '' } }]
        })
      })
    }
    if (e.type === 'tool' && e.text)
      update({
        sessionUpdate: 'tool_call',
        toolCallId: randomUUID(),
        title: '设备桥',
        kind: 'other',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: e.text } }]
      })
  }
  return { receive, event, close: () => end('Cursor 窗口已关闭。', true) }
}
