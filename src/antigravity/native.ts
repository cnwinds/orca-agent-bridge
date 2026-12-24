import { randomUUID } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import { windowModels } from '../native/model-labels.ts'
import type { NativeEvent, NativeServer, NativeTarget } from '../native/types.ts'

type Id = string | number
type Packet = Record<string, unknown>
type Turn = { id: Id; sent: boolean; cancelled: boolean; text: string; tools: Set<string> }
function object(v: unknown): v is Packet {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function sameProject(cwd: unknown, workspace: string) {
  return (
    typeof cwd === 'string' &&
    isAbsolute(cwd) &&
    !/^[\\/]{2}|[\x00-\x1f]/.test(cwd) &&
    relative(workspace, cwd) === ''
  )
}

function promptText(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 256) return
  const lines: string[] = []
  for (const block of value) {
    if (!object(block) || block.type !== 'text' || typeof block.text !== 'string') return
    lines.push(block.text)
  }
  const text = lines.join('\n')
  if (text.trim() && text.length <= 24000) return text
}

// 只实现当前连接的 ACP 新文本会话。探测在临时目录内进行，不能占用授权或读取其他窗口。
// 任何 cwd、MCP、认证信息和扩展参数均不会转发到中心。
export function createAgyServer(
  target: NativeTarget,
  send: (packet: unknown) => void,
  launchFull: boolean
): NativeServer {
  const catalog = target.catalog
  const rows = windowModels('antigravity', catalog, target.model)
  const choices = rows.flatMap((row) => {
    const levels = row.supportedReasoningEfforts.map((x) => x.reasoningEffort)
    return (levels.length ? levels : [undefined]).map((effort) => ({
      model: row.model,
      effort,
      modelId: effort ? row.model + ':' + effort : row.model,
      name: row.displayName + (effort ? ' (' + effort + ')' : '')
    }))
  })
  const preferred = target.model || catalog?.model
  const defaultFor = (model: string | undefined) => {
    const level = model === catalog?.model ? catalog?.effort : undefined
    const fallback = rows.find((row) => row.model === model)?.defaultReasoningEffort
    return (
      choices.find((c) => c.model === model && c.effort === (level ?? fallback)) ??
      choices.find((c) => c.model === model)
    )
  }
  let selected = defaultFor(preferred) ?? choices[0]
  let initialized = false
  let sessionId = ''
  let cwd: unknown
  let validDirs = false
  let attached = false
  let closed = false
  let turn: Turn | undefined
  const reply = (id: Id, result: Packet) => {
    if (!closed) send({ jsonrpc: '2.0', id, result })
  }
  const error = (id: Id, message: string, code = -32602) => {
    if (!closed) send({ jsonrpc: '2.0', id, error: { code, message: message.slice(0, 1000) } })
  }
  const update = (body: Packet) => {
    if (!closed) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: body } })
  }
  const reject = (id: Id, message: string) => {
    target.rejected?.(message)
    error(id, message)
  }
  const configOptions = () => [
    {
      id: 'mode',
      category: 'mode',
      name: 'Permission mode',
      type: 'select',
      currentValue: 'default',
      options: [{ value: 'default', name: 'Default' }]
    },
    {
      id: 'model',
      category: 'model',
      name: 'Model',
      type: 'select',
      currentValue: selected.model,
      options: rows.map((r) => ({ value: r.model, name: r.displayName }))
    },
    ...(selected.effort
      ? [
          {
            id: 'effort',
            category: 'thought_level',
            name: 'Reasoning effort',
            type: 'select',
            currentValue: selected.effort,
            options: choices
              .filter((c) => c.model === selected.model)
              .map((c) => ({ value: c.effort, name: c.effort }))
          }
        ]
      : [])
  ]
  const menus = () => ({
    configOptions: configOptions(),
    models: {
      currentModelId: selected.modelId,
      availableModels: choices.map(({ modelId, name }) => ({ modelId, name }))
    },
    modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] }
  })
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
    const t: Turn = { id, sent: false, cancelled: false, text: '', tools: new Set() }
    turn = t
    try {
      if (!attached) {
        attached = true
        const opened = target.direct
          ? await target.open(selected.model, undefined, !launchFull)
          : await target.open(selected.model)
        if (turn !== t || closed) return
        if (opened.model !== selected.model) {
          end('中心返回了不同的模型，请检查设备桥设置。', true)
          return
        }
      }
      if (t.cancelled) return finish(t)
      t.sent = true
      await target.send(text, selected.effort, selected.model)
    } catch (e) {
      if (turn !== t || closed) return
      const reason = e instanceof Error ? e.message : 'Antigravity 会话请求失败。'
      if (!t.sent) {
        attached = false
        target.rejected?.(reason)
      }
      finish(t, reason)
    }
  }
  function receive(packet: unknown) {
    if (closed || !object(packet) || packet.jsonrpc !== '2.0' || typeof packet.method !== 'string')
      return
    const { id, method } = packet
    const p = object(packet.params) ? packet.params : {}
    if (method === 'session/cancel' && id === undefined) {
      if (turn && sessionId && p.sessionId === sessionId && !turn.cancelled) {
        turn.cancelled = true
        if (turn.sent) target.cancel()
      }
      return
    }
    if (typeof id !== 'string' && typeof id !== 'number') return
    if (method === 'initialize') {
      if (initialized || p.protocolVersion !== 1 || !target.agyVersion || !choices.length)
        return error(id, 'Antigravity 不可用，请核对设备桥授权和中心模型。', -32600)
      initialized = true
      return reply(id, {
        protocolVersion: 1,
        agentInfo: {
          name: 'Antigravity ACP Server',
          title: '个人设备桥 · Antigravity',
          version: target.agyVersion
        },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, resume: {}, close: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } }
        },
        authMethods: []
      })
    }
    if (!initialized) return error(id, '请先初始化设备桥。', -32600)
    if (method === 'session/list') return reply(id, { sessions: [] })
    if (method === 'session/new') {
      if (sessionId || typeof p.cwd !== 'string') return error(id, '此连接仅支持新建一次会话。')
      cwd = p.cwd
      validDirs =
        p.additionalDirectories == null ||
        (Array.isArray(p.additionalDirectories) && p.additionalDirectories.length === 0)
      sessionId = randomUUID()
      return reply(id, { sessionId, ...menus() })
    }
    if (!sessionId || p.sessionId !== sessionId) return error(id, '设备桥仅支持当前新建的会话。', -32002)
    if (method === 'session/close') {
      reply(id, {})
      return end('原生会话已结束。', true)
    }
    if (method === 'session/load' || method === 'session/resume') {
      if (p.cwd !== cwd || turn) return error(id, '无法恢复此会话。')
      return reply(id, menus())
    }
    if (turn) return error(id, '请等待当前任务完成或先停止本轮。')
    switch (method) {
      case 'session/set_config_option': {
        const next =
          p.configId === 'model' && typeof p.value === 'string'
            ? (choices.find((c) => c.modelId === p.value) ?? defaultFor(p.value))
            : p.configId === 'effort'
              ? choices.find((c) => c.model === selected.model && c.effort === p.value)
              : p.configId === 'mode' && p.value === 'default'
                ? selected
                : undefined
        if (!next) return reject(id, '不支持此 Antigravity 配置，请核对模型、推理强度和权限。')
        selected = next
        return reply(id, { configOptions: configOptions() })
      }
      case 'session/set_mode':
        if (p.modeId !== 'default') return reject(id, '设备桥仅支持 Ask 或 Full Access。')
        return reply(id, {})
      case 'session/set_model': {
        const next =
          choices.find((c) => c.modelId === p.modelId) ??
          (typeof p.modelId === 'string' ? defaultFor(p.modelId) : undefined)
        if (!next) return reject(id, '请选择个人设备桥授权的 Antigravity 模型。')
        selected = next
        return reply(id, {})
      }
      case 'session/prompt': {
        if (!validDirs || !sameProject(cwd, target.workspace))
          return reject(id, '请在设备桥授权的项目内新建 Antigravity Chat，不能添加额外目录。')
        if (!target.direct && launchFull !== target.fullAccess)
          return reject(
            id,
            target.fullAccess
              ? '请将 Antigravity Chat 权限设为 Full Access（完全访问）。'
              : '请将 Antigravity Chat 权限设为 Ask（询问）。'
          )
        const text = promptText(p.prompt)
        if (!text) return reject(id, '设备桥仅支持 1 至 24000 字符的纯文本消息。')
        return void prompt(id, text)
      }
      default:
        return error(id, '此设备桥版本不支持该方法。', -32601)
    }
  }
  function event(e: NativeEvent) {
    if (closed) return
    if (e.type === 'closed') return end(e.text || '设备桥已断开。', false)
    const t = turn
    if (!t?.sent) return
    if (e.type === 'failure') return finish(t, e.text || 'Antigravity 请求失败。')
    const chunk = (text: string) => {
      if (!text || t.cancelled) return
      if (t.text.length + text.length > 1024 * 1024) return end('本轮回复过长，已结束会话。', true)
      t.text += text
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    }
    if (e.type === 'complete') {
      if (e.text.startsWith(t.text)) chunk(e.text.slice(t.text.length))
      return finish(t)
    }
    if (t.cancelled) return
    if (e.type === 'delta') return chunk(e.text)
    if (e.type === 'command') {
      const first = !t.tools.has(e.id)
      t.tools.add(e.id)
      const body: Packet = {
        sessionUpdate: first ? 'tool_call' : 'tool_call_update',
        toolCallId: e.id,
        title: e.text,
        kind: 'execute',
        name: 'run_command',
        rawInput: { command: e.text, cwd: e.cwd },
        status:
          e.status === 'inProgress' ? 'in_progress' : e.status === 'completed' ? 'completed' : 'failed'
      }
      if (e.status !== 'inProgress') {
        body.rawOutput = { exitCode: e.exitCode, durationMs: e.durationMs }
        body.content = [{ type: 'content', content: { type: 'text', text: e.output || '' } }]
      }
      return update(body)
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
  return { receive, event, close: () => end('原生窗口已关闭。', true) }
}
