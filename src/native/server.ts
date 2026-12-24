import { randomUUID } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import { safeEffort, safeModel, supportsEffort } from '../core/models.ts'
import { CODEX_VERSION } from '../core/releases.ts'
import { windowModels } from './model-labels.ts'
import type { NativeEvent, NativeServer, NativeTarget } from './types.ts'

type Packet = Record<string, unknown>
type Id = string | number

function object(v: unknown): v is Packet {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}
function sameFolder(workspace: string, cwd: unknown) {
  return (
    typeof cwd === 'string' &&
    isAbsolute(cwd) &&
    !/^[\\/]{2}|[\x00-\x1f]/.test(cwd) &&
    relative(workspace, cwd) === ''
  )
}

// 只承认面板已授权的模式。Orca 在建会话和发消息时使用两种不同的沙箱格式。
function policyMatches(p: Packet, full: boolean, opening: boolean) {
  if (
    p.permissions != null ||
    p.environments != null ||
    p.runtimeWorkspaceRoots != null ||
    (opening ? p.sandboxPolicy : p.sandbox) != null
  )
    return false
  const s = opening ? p.sandbox : p.sandboxPolicy
  if (s == null && p.approvalPolicy == null && p.approvalsReviewer == null) return !full
  if (p.approvalsReviewer != null && p.approvalsReviewer !== 'user') return false
  if (opening) {
    return full
      ? s === 'danger-full-access' && p.approvalPolicy === 'never'
      : s === 'read-only' && p.approvalPolicy === 'on-request'
  }
  return (
    object(s) &&
    (full
      ? s.type === 'dangerFullAccess' && p.approvalPolicy === 'never'
      : s.type === 'readOnly' &&
        (s.networkAccess == null || s.networkAccess === false) &&
        p.approvalPolicy === 'on-request')
  )
}

function promptText(input: unknown): string | null {
  if (!Array.isArray(input) || !input.length || input.length > 256) return null
  const parts: string[] = []
  for (const block of input) {
    if (!object(block) || block.type !== 'text' || typeof block.text !== 'string') return null
    parts.push(block.text)
  }
  const text = parts.join('\n')
  return text.trim() && text.length <= 24000 ? text : null
}

function now() {
  return Math.floor(Date.now() / 1000)
}

function beginTurn() {
  const id = randomUUID()
  return {
    data: {
      id,
      rootTurnId: id,
      status: 'inProgress',
      items: [],
      itemsView: 'notLoaded',
      startedAt: now(),
      completedAt: null,
      durationMs: null,
      error: null
    },
    started: Date.now(),
    cancelling: false,
    messageId: '',
    text: '',
    lastText: '',
    commands: new Map<string, { id: string; command: string; cwd: string }>(),
    pending: [] as NativeEvent[] | null,
    queuedSize: 0
  }
}
type Turn = ReturnType<typeof beginTurn>

// 每个连接至多认领一次会话。探测模型、配置和版本不会占用或关闭设备桥。
export function createNativeServer(target: NativeTarget, write: (packet: Packet) => void): NativeServer {
  const { workspace } = target
  let fullAccess = target.fullAccess
  const combined = target.combined
  const catalog = combined?.catalog ?? target.catalog
  const preferred = target.model || catalog?.model
  const listed = combined
    ? catalog?.data.filter((row) => !target.model || row.model === target.model)
    : windowModels('codex', catalog, target.model)
  const defaultLevel = (name: string) =>
    name === catalog?.model
      ? catalog?.effort
      : listed?.find((row) => row.model === name)?.defaultReasoningEffort
  const fallback = 'bridge-default'
  let selected = target.model || fallback
  let model = selected
  let initialized = false
  let owned = false
  let exited = false
  let ended = false
  let opening: Id | undefined
  let sending: Id | undefined
  let threadId = ''
  let createdAt = 0
  let turn: Turn | undefined
  const sent = new Set<string>()

  function reply(id: Id, result: Packet) {
    if (!exited) write({ id, result })
  }
  function error(id: Id | null, message: string, code = -32602) {
    if (!exited) write({ id, error: { code, message } })
  }
  function notify(method: string, params: Packet) {
    if (!exited) write({ method, params })
  }
  function stop() {
    if (!owned) return
    owned = false
    target.stop()
  }
  function thread(includeTurns = false) {
    return {
      id: threadId,
      sessionId: threadId,
      cwd: workspace,
      createdAt,
      updatedAt: now(),
      model,
      modelProvider: 'device-bridge',
      cliVersion: CODEX_VERSION,
      source: 'appServer',
      ephemeral: true,
      historyMode: 'legacy',
      path: null,
      preview: '',
      status: turn ? { type: 'active', activeFlags: [] } : { type: 'idle' },
      turns: includeTurns && turn ? [turn.data] : []
    }
  }
  function item(t: Turn, method: string, body: Packet) {
    notify('item/' + method, { threadId, turnId: t.data.id, item: body })
  }
  function startText(t: Turn) {
    if (t.messageId) return
    t.messageId = randomUUID()
    item(t, 'started', { type: 'agentMessage', id: t.messageId, text: '' })
  }
  function finishText(t: Turn, phase: 'commentary' | 'final_answer') {
    if (!t.messageId) return
    item(t, 'completed', { type: 'agentMessage', id: t.messageId, text: t.text, phase })
    t.lastText = t.text
    t.messageId = ''
    t.text = ''
  }
  // Orca 将同一 id 的两次通知合并为一条可展开的 shell 工具记录。
  function commandItem(t: Turn, e: Extract<NativeEvent, { type: 'command' }>) {
    const started = t.commands.get(e.id)
    const running = e.status === 'inProgress'
    if (running && started) return
    if (!started) finishText(t, 'commentary')
    const info = started ?? { id: randomUUID(), command: e.text, cwd: e.cwd }
    if (running) t.commands.set(e.id, info)
    else t.commands.delete(e.id)
    item(t, running ? 'started' : 'completed', {
      ...info,
      type: 'commandExecution',
      source: 'agent',
      processId: null,
      commandActions: [],
      status: e.status,
      exitCode: e.exitCode ?? null,
      durationMs: e.durationMs ?? null,
      aggregatedOutput: e.output ?? null
    })
  }
  function finish(t: Turn, status: 'completed' | 'failed' | 'interrupted', message = '') {
    finishText(t, 'final_answer')
    turn = undefined
    notify('turn/completed', {
      threadId,
      turn: {
        ...t.data,
        status,
        completedAt: now(),
        durationMs: Date.now() - t.started,
        error:
          status === 'failed'
            ? {
                message: message.slice(0, 1000) || '设备桥本轮失败。',
                codexErrorInfo: null,
                additionalDetails: null
              }
            : null
      }
    })
  }
  function end(message: string) {
    if (ended) return
    ended = true
    if (opening !== undefined) error(opening, message, -32000)
    if (sending !== undefined) error(sending, message, -32000)
    if (turn && !turn.pending) finish(turn, turn.cancelling ? 'interrupted' : 'failed', message)
    turn = undefined
    if (threadId) notify('thread/closed', { threadId })
    stop()
  }
  function event(e: NativeEvent) {
    if (exited || ended) return
    if (e.type === 'closed') return end(e.text.slice(0, 512) || '工作机会话已关闭。')
    const t = turn
    if (!t) return
    // 即便中心同步返回事件，也必须先让 Orca 收到 turn/start 应答和用户消息回显。
    if (t.pending) {
      t.queuedSize += Buffer.byteLength(e.text)
      if (e.type === 'command') {
        t.queuedSize +=
          Buffer.byteLength(e.id) + Buffer.byteLength(e.cwd) + Buffer.byteLength(e.output ?? '')
      }
      if (t.pending.length >= 4096 || t.queuedSize > 1024 * 1024)
        return end('等待发送确认时收到过多事件。')
      t.pending.push(e)
      return
    }
    if (e.type === 'complete' || e.type === 'failure') {
      if (t.cancelling) return finish(t, 'interrupted')
      if (e.type === 'failure') return finish(t, 'failed', e.text)
      if (e.text && (t.messageId || e.text !== t.lastText)) {
        startText(t)
        t.text = e.text
      }
      return finish(t, 'completed')
    }
    // 中断后保留命令的运行态，Orca 在 turn/completed 时会把未完成项标为中断。
    if (t.cancelling) return
    if (e.type === 'command') return commandItem(t, e)
    if (!e.text) return
    if (e.type === 'tool') {
      finishText(t, 'commentary')
      const id = randomUUID()
      item(t, 'started', { type: 'agentMessage', id, text: '', phase: 'commentary' })
      item(t, 'completed', {
        type: 'agentMessage',
        id,
        text: '设备桥 · ' + e.text.slice(0, 2600),
        phase: 'commentary'
      })
    } else if (e.type === 'delta') {
      if (t.text.length + e.text.length > 1024 * 1024) return end('本轮回复过长，已停止设备桥。')
      startText(t)
      t.text += e.text
      notify('item/agentMessage/delta', {
        threadId,
        turnId: t.data.id,
        itemId: t.messageId,
        delta: e.text
      })
    }
  }

  async function open(id: Id, requested: string) {
    opening = id
    owned = true
    let result: { model: string; effort?: string }
    try {
      // 只在新建线程时选择智能体。对 Orca 保留带来源的 ID，中心只接收实际模型名。
      const choice = combined?.resolve(requested)
      result = choice
        ? await target.open(choice.model, choice.provider)
        : target.direct
          ? await target.open(requested, 'codex', !fullAccess)
          : await target.open(requested)
      if (choice && combined)
        result = { ...result, model: combined.alias(choice.provider, result.model) }
    } catch {
      return end('无法建立设备桥会话，请在工作机检查项目、授权和中心状态。')
    }
    if (ended || exited) return
    opening = undefined
    selected = requested || fallback
    model = result.model || selected
    threadId = randomUUID()
    createdAt = now()
    const data = thread()
    reply(id, {
      thread: data,
      model,
      modelProvider: 'device-bridge',
      serviceTier: null,
      reasoningEffort: result.effort ?? defaultLevel(model) ?? null,
      cwd: workspace,
      runtimeWorkspaceRoots: [workspace],
      instructionSources: [],
      disabledPluginIds: [],
      approvalPolicy: fullAccess ? 'never' : 'on-request',
      approvalsReviewer: 'user',
      sandbox: fullAccess ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false }
    })
    notify('thread/started', { thread: data })
  }
  async function send(
    id: Id,
    text: string,
    clientId: string | null,
    effort?: string,
    nextModel?: string
  ) {
    sending = id
    const t = (turn = beginTurn())
    try {
      const raw = nextModel && combined ? combined.resolve(nextModel).model : nextModel
      await target.send(text, effort, raw)
      if (nextModel) model = nextModel
    } catch {
      if (ended || exited) return
      sending = undefined
      turn = undefined
      return error(id, '工作机未接受本轮，请在个人设备桥中检查授权和连接。', -32000)
    }
    if (ended || exited) return
    sending = undefined
    if (clientId) {
      sent.add(clientId)
      if (sent.size > 256) sent.delete(sent.values().next().value!)
    }
    reply(id, { turn: t.data })
    notify('turn/started', { threadId, turn: t.data })
    const user = { type: 'userMessage', id: randomUUID(), clientId, content: [{ type: 'text', text }] }
    item(t, 'started', user)
    item(t, 'completed', user)
    const buffered = t.pending!
    t.pending = null
    for (const e of buffered) event(e)
  }
  function receive(packet: unknown) {
    if (exited) return
    if (!object(packet)) return error(null, '请求格式不正确。', -32600)
    const { id, method } = packet
    if (id === undefined) return // initialized 等通知不需要回复。
    if (typeof id !== 'string' && typeof id !== 'number') return error(null, '无效请求标识。', -32600)
    if (typeof method !== 'string') return error(id, '请求缺少方法名。', -32600)
    const p = packet.params ?? {}
    if (!object(p)) return error(id, '无效请求参数。')
    if (ended) return error(id, '设备桥会话已结束。请在插件中重新授权并新建聊天。', -32000)
    if (method === 'initialize') {
      if (initialized) return error(id, '会话已初始化。', -32600)
      initialized = true
      return reply(id, {
        userAgent: 'orca-device-bridge/' + CODEX_VERSION,
        platformFamily: process.platform === 'win32' ? 'windows' : 'unix',
        platformOs:
          process.platform === 'win32'
            ? 'windows'
            : process.platform === 'darwin'
              ? 'macos'
              : process.platform
      })
    }
    if (!initialized) return error(id, '请先初始化设备桥。', -32600)
    switch (method) {
      case 'account/read':
        return reply(id, { account: null, userId: null, requiresOpenaiAuth: false })
      case 'model/list':
        if (listed?.length) {
          const offset = p.cursor == null ? 0 : Number(p.cursor)
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > listed.length)
            return error(id, '无效的模型页码。')
          const limit =
            typeof p.limit === 'number' && Number.isInteger(p.limit) && p.limit > 0
              ? Math.min(p.limit, 100)
              : 100
          return reply(id, {
            data: listed.slice(offset, offset + limit).map((row) => ({
              ...row,
              id: row.model,
              isDefault: row.model === preferred,
              hidden: false,
              inputModalities: ['text'],
              supportsPersonality: false,
              serviceTiers: []
            })),
            nextCursor: offset + limit < listed.length ? String(offset + limit) : null
          })
        }
        return reply(id, {
          data: [
            {
              id: model,
              model,
              displayName: '🔗 ' + (model === 'bridge-default' ? '默认模型' : model),
              description: '使用工作机已授权的个人中心。请在原生 Chat 中选择模型。',
              isDefault: true,
              hidden: false,
              supportedReasoningEfforts: [],
              inputModalities: ['text'],
              supportsPersonality: false,
              serviceTiers: []
            }
          ],
          nextCursor: null
        })
      case 'config/read':
        return reply(id, {
          config: {
            model: preferred || model,
            model_provider: 'device-bridge',
            ...(preferred && defaultLevel(preferred)
              ? { model_reasoning_effort: defaultLevel(preferred) }
              : {})
          },
          origins: {},
          layers: []
        })
      case 'configRequirements/read':
        return reply(id, { requirements: null })
      case 'skills/list':
      case 'mcpServerStatus/list':
      case 'app/list':
      case 'thread/list':
        return reply(id, { data: [], nextCursor: null })
      case 'thread/loaded/list':
        return reply(id, { data: threadId ? [threadId] : [], nextCursor: null })
      case 'thread/resume':
      case 'thread/fork':
        return error(id, '设备桥使用临时会话，不支持恢复或派生已有会话。请新建聊天。', -32600)
      case 'thread/start':
      case 'turn/start': {
        const starting = method === 'thread/start'
        if (starting && (threadId || opening !== undefined)) return error(id, '此连接已有会话。')
        if (!starting && (!threadId || p.threadId !== threadId))
          return error(id, '未找到当前工作机会话。')
        // 仅回传给当前授权面板的固定提示，不记录原生请求、路径或消息正文。
        const reject = (reason: string) => {
          target.rejected?.(reason)
          error(id, reason)
        }
        if ((starting || p.cwd != null) && !sameFolder(workspace, p.cwd))
          return reject('原生 Chat 目录与设备桥授权的工作区不一致。请在已授权的项目新建 Chat。')
        // 自动接入取两侧更严格的权限。原生 Full Access 不能越过工作机逐次审批。
        // 既有完全访问的执行器不可在切为 Ask 后继续使用。
        const nativeFull = target.direct && policyMatches(p, true, starting)
        if (starting && target.direct) fullAccess = target.fullAccess && !!nativeFull
        const nativeAuto =
          target.direct &&
          !fullAccess &&
          p.approvalsReviewer === 'auto_review' &&
          p.approvalPolicy === 'on-request' &&
          p.permissions == null &&
          p.environments == null &&
          p.runtimeWorkspaceRoots == null &&
          (starting
            ? p.sandbox === 'workspace-write' && p.sandboxPolicy == null
            : p.sandbox == null && object(p.sandboxPolicy) && p.sandboxPolicy.type === 'workspaceWrite')
        // Auto 中的写入目录、联网和自动批准参数不参与工作机执行器配置。
        if (!nativeFull && !nativeAuto && !policyMatches(p, fullAccess, starting))
          return reject(
            fullAccess
              ? '请将原生 Chat 权限设为完全访问（Full Access），或在侧栏重新授权。'
              : '请将原生 Chat 权限设为逐次询问（Ask），或在侧栏重新授权。'
          )
        // Orca 新窗口会带上上次选用的模型。只在新建且面板未锁定模型时采纳该选择。
        const settings =
          object(p.collaborationMode) && object(p.collaborationMode.settings)
            ? p.collaborationMode.settings
            : null
        const requested = p.model ?? settings?.model
        if (
          (requested != null && !safeModel(requested)) ||
          (p.model != null && settings?.model != null && p.model !== settings.model)
        )
          return reject('原生 Chat 传入的模型标识无效或冲突，请重新选择模型。')
        const changing = !!catalog && !target.model
        const desired = requested === fallback && changing ? catalog.model : requested
        if (changing && desired && !catalog.data.some((row) => row.model === desired))
          return reject('中心没有列出该模型，请在原生 Chat 中选择中心提供的模型。')
        if (starting && !target.model)
          return void open(id, desired && desired !== fallback ? desired : '')
        if (!changing && desired != null && desired !== model && desired !== selected)
          return reject(
            starting
              ? '原授权已锁定模型。请选择同一模型，或撤销后重新授权。'
              : '此会话已锁定模型。请切回原模型，或结束会话后重新授权。'
          )
        if (starting) return void open(id, target.model)
        if (turn) return error(id, '设备桥当前仅支持一轮任务。请等待本轮结束或停止本轮。')
        const text = promptText(p.input)
        if (!text)
          return error(id, '设备桥当前仅接受 1 至 24000 字符的纯文本，请移除图片、附件或技能引用。')
        if (object(p.collaborationMode) && p.collaborationMode.mode !== 'default')
          return error(id, '设备桥当前只支持默认对话模式。')
        const nextModel = changing && desired ? desired : model
        if (combined && combined.resolve(model).provider !== combined.resolve(nextModel).provider)
          return reject('切换智能体请新建 Chat。当前对话可以切换同一智能体的模型。')
        const level =
          p.effort ??
          settings?.reasoning_effort ??
          (nextModel !== model ? defaultLevel(nextModel) : undefined)
        if (
          p.effort != null &&
          settings?.reasoning_effort != null &&
          p.effort !== settings.reasoning_effort
        )
          return reject('本轮的推理强度冲突，请重新选择。')
        if (
          level != null &&
          (!safeEffort(level) ||
            (catalog &&
              !supportsEffort(
                catalog.data.find((row) => row.model === nextModel),
                level
              )))
        )
          return reject('中心当前模型不支持此推理强度，请在原生 Chat 中重新选择。')
        const clientId = p.clientUserMessageId
        if (
          clientId != null &&
          (typeof clientId !== 'string' || !clientId || clientId.length > 1024 || sent.has(clientId))
        )
          return error(id, '用户消息标识无效或已接收，未重复发送。')
        return void send(
          id,
          text,
          clientId ?? null,
          level ?? undefined,
          changing ? nextModel : undefined
        )
      }
      case 'thread/read':
      case 'thread/goal/get':
      case 'thread/unsubscribe':
      case 'turn/interrupt':
        if (!threadId || p.threadId !== threadId) return error(id, '未找到当前工作机会话。')
        if (method === 'thread/read')
          return reply(id, { thread: thread(p.includeTurns === true), readState: null })
        if (method === 'thread/goal/get') return reply(id, { goal: null })
        if (method === 'thread/unsubscribe') {
          reply(id, { status: 'unsubscribed' })
          return end('已结束设备桥会话。')
        }
        if (!turn || turn.data.id !== p.turnId) return error(id, '指定回合已经结束。')
        if (!turn.cancelling) {
          turn.cancelling = true
          target.cancel()
        }
        return reply(id, {})
      default:
        return error(id, '此设备桥版本不支持该方法。', -32601)
    }
  }
  return {
    receive,
    event,
    close() {
      exited = true
      end('原生会话窗已关闭。')
    }
  }
}
