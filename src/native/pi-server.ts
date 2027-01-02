// Pi Chat 通过逐行 JSON RPC 调用。目录探测和 get_state 均不能占用中心会话。
import { randomUUID } from 'node:crypto'
import {
  contextLimit,
  fits,
  imageLimit,
  imageSize,
  isImage,
  legacyTextLimit,
  textLimit,
  withContext,
  type Extra,
  type Image
} from '../core/input.ts'
import { isRelay, type BridgeModel } from '../core/models.ts'
import { paragraphGap } from '../core/paragraph.ts'
import { agentNames, type Provider } from '../protocol.ts'
import { attachedPaths, readAttachments } from './attachments.ts'
import { ChatLog, transcript, type Exchange } from './chat-log.ts'
import { adjustable, effortFor, ignoresLevel, levelOf, levels } from './hosted.ts'
import type { NativeEvent, NativeServer, NativeTarget, Opened } from './types.ts'
import { permissionDialogs } from './permissions.ts'

type Packet = Record<string, unknown>
// 窗口在本机的位置，以及聊天记录和图片的处理方式。
export type Place = {
  cwd: string
  // Pi 的数据目录。没有时不保存聊天记录。
  agentDir?: string
  // 使用了一份聊天记录，供以后清除。
  saved?: (path: string) => void
  // 把图片缩到 max 个 base64 字符以内，做不到时返回空值。
  shrink?: (image: Image, max: number) => Promise<Image | undefined>
}
const unavailable = '请在 Pi Chat 中重新选择中心已授权的模型和推理强度。'
const unknownModel =
  '中心没有向这台电脑开放所选模型。请运行 orca agent models --agent pi 查看可用的模型 ID。'
const invalidLaunch = '设备桥不支持自定义工具或这种启动方式，请新建 Pi Chat。'
const oldCenter = '中心的插件版本较旧，还不能接收图片。请先升级中心。'
const noImages = '所选模型不支持图片，请换一个模型。'
const tooLarge = '图片过大，请压缩后再发。'

function modelInfo(row: BridgeModel, images: boolean) {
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
    input: images ? ['text', 'image'] : ['text'],
    reasoning: adjustable(row),
    thinkingLevelMap
  }
}

const accepted = ['--provider', '--model', '--thinking', '--session', '--fork']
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
    if (!accepted.includes(name) || values.has(name)) return
    values.set(name, value)
  }
  if (noTools && !catalog) return
  const session = values.get('--session')
  const fork = values.get('--fork')
  if ([catalog, session, fork].filter(Boolean).length > 1) return
  const provider = values.get('--provider')
  const model = values.get('--model')
  if (provider && (!model || provider.includes('/'))) return
  return {
    catalog,
    session,
    fork,
    model: provider ? provider + '/' + model : model,
    effort: values.get('--thinking')
  }
}

// 这几个服务每一步都要重新发送全部内容，总量有限，附件和早先的对话要少带一些。
const compact: Provider[] = ['cursor', 'dsh', 'kiro']

type Pending = {
  prompt: string
  images: Image[]
  behavior: 'steer' | 'followUp'
  bytes: number
}
// 按窗口限制排队总量，给一条带大图的合法输入留出空间。
const queueLimit = 128
// 连续点击不算再次停止。
const forceAfter = 2000
const queueBytes = 96 * 1024 * 1024

type Turn = {
  managing?: boolean
  prompt: string
  images: Image[]
  cancelling: boolean
  cancelledAt?: number
  // 已交给中心，或正在逐张发送图片。
  sending: boolean
  compacting?: boolean
  retrying?: { attempt?: number; maxAttempts?: number }
  steerTurn?: string
  steering?: { id: string; images: Image[]; submitted: boolean }
  text: string
  // 补齐段落后的显示文本。历史记录按工具分条写入，仍用原文计算偏移。
  display: string
  // 用户消息是否已写入记录，以及回答中已写入的长度。
  asked: boolean
  logged: number
  stamp: number
  tools: Map<string, string>
}

export function createPiServer(
  target: NativeTarget,
  write: (packet: Packet) => void,
  launch: string[] = [],
  place: Place = { cwd: process.cwd() }
): NativeServer {
  // Orca 对 Pi 原生界面仅支持 Full Access。实际工具权限始终由工作机授权决定。
  const opts = options(launch)
  const { catalog, find, route } = target
  const rows = catalog.data
  const supportsChat = (model: string) => route(model)?.extended ?? target.extended
  const scope = (model: string) => {
    const actual = route(model)
    if (!actual?.source) return undefined
    return isRelay(actual.model) ? actual.source + '/' + actual.model : actual.source
  }
  const models = rows.map((row) => modelInfo(row, supportsChat(row.model) && row.images === true))
  let log: ChatLog | undefined
  let unreadable = ''
  try {
    const { cwd, agentDir, saved } = place
    if (opts?.fork && agentDir) log = ChatLog.fork(opts.fork, cwd, agentDir, saved)
    else if (opts?.fork) unreadable = invalidLaunch
    else if (opts?.session) {
      log = ChatLog.open(opts.session, saved)
      saved?.(log.path)
    } else log = ChatLog.create(cwd, opts?.catalog ? undefined : agentDir, saved)
  } catch (e) {
    unreadable = e instanceof Error && !('code' in e) ? e.message : '无法读取聊天记录，请新建 Pi Chat。'
  }
  const resuming = !!log?.model
  // 只允许旧版无来源记录回退到默认模型。已绑定中心的会话不能自动切换到其他来源。
  const scoped = (id?: string) => /^bridge-[a-z]+\/[a-f0-9]{24}\./.test(id ?? '')
  const selected =
    opts?.model === undefined
      ? (find(log?.model ?? '') ?? (scoped(log?.model) ? undefined : catalog.model))
      : (find(opts.model) ??
        (resuming && !scoped(opts.model) && !scoped(log?.model) ? catalog.model : undefined))
  const defaultEffort = (row: BridgeModel) =>
    row.model === catalog.model
      ? (catalog.effort ?? row.defaultReasoningEffort)
      : row.defaultReasoningEffort
  let row = rows.find((row) => row.model === selected)
  const wanted = row && ignoresLevel(row, opts?.effort) ? undefined : opts?.effort
  let effort = row && (wanted ? effortFor(row, wanted) : defaultEffort(row))
  if (row && resuming) effort = (wanted ? effort : effortFor(row, log?.effort)) ?? defaultEffort(row)
  const invalid = !opts
    ? invalidLaunch
    : unreadable
      ? unreadable
      : !row && opts.model
        ? unknownModel
        : !row || (wanted && !effort && !resuming)
          ? unavailable
          : ''
  let turn: Turn | undefined
  const pending: Pending[] = []
  let held = 0
  let subagents = new Set<string>()
  let warned = false
  let owner: Provider | undefined
  let origin: string | undefined
  let owned = false
  let closed = false
  const permissions = permissionDialogs(target, write, note)
  const manageCommand = '/bridge-permissions'
  // 从权限菜单首次进入窗口时，留到第一条真实消息再补历史，不必重复启动执行器。
  let openedForMenu: Opened | undefined

  function reply(p: Packet, data: unknown = {}, error = '') {
    if (!closed)
      write({
        type: 'response',
        command: p.type,
        ...(p.id !== undefined && { id: p.id }),
        ...(error ? { success: false, error } : { success: true, data })
      })
  }

  function note(text: string) {
    write({
      type: 'tool_execution_end',
      toolName: '工作机',
      toolCallId: randomUUID(),
      result: { content: [{ type: 'text', text: text.slice(0, 2600) }] }
    })
  }

  function ask(t: Turn, images: Image[]) {
    if (t.managing || t.asked || !row || !log) return
    t.asked = true
    log.ask(t.prompt, images, row.model, levelOf(row, effort), scope(row.model))
  }

  function drain() {
    held = 0
    return pending.splice(0)
  }

  // Orca 用先入先出的用户回显确认输入。一次只允许队首的一条插话在途，
  // 不能越过 followUp，也不能在中心确认前写历史。
  async function steer(t: Turn) {
    const item = pending[0]
    if (
      closed ||
      t !== turn ||
      !t.steerTurn ||
      !target.steer ||
      !row ||
      !owner ||
      t.compacting ||
      t.cancelling ||
      t.steering ||
      item?.behavior !== 'steer'
    )
      return
    const request = { id: randomUUID(), images: item.images, submitted: false }
    t.steering = request
    try {
      const images = item.images.length ? await fit(item.images) : []
      if (t !== turn || t.steering !== request || t.cancelling) return
      request.images = images
      const { message, files } = prepare(
        item.prompt,
        compact.includes(owner),
        supportsChat(row.model),
        !!row.images
      )
      const attached = files.length ? await fit([...images, ...files]) : images
      if (t !== turn || t.steering !== request || t.cancelling) return
      if (t.compacting) {
        t.steering = undefined
        return
      }
      request.submitted = true
      if (fits(attached) && (await target.steer(t.steerTurn, request.id, message, attached))) return
    } catch {
      // 检查项目或准备附件失败时保留队列，普通发送时将重新校验并明确报告。
    }
    if (turn === t && t.steering === request) {
      t.steering = undefined
      t.steerTurn = undefined
    }
  }

  function steering(t: Turn, e: Extract<NativeEvent, { type: 'steering' }>) {
    if (t.cancelling || !row || !log) return
    if (e.state === 'ready') {
      t.steerTurn = e.turn
      void steer(t)
      return
    }
    const current = t.steering
    if (!current || e.turn !== t.steerTurn || e.id !== current.id || !pending.length) return
    t.steering = undefined
    if (e.state === 'deferred') {
      t.steerTurn = undefined
      return
    }
    const item = pending.shift()!
    held -= item.bytes
    // 只分开两段回答，保持同一个 agent 和回合，工具编号仍在原窗口。
    if (t.text) {
      if (t.text.length > t.logged) log.finish(t.text.slice(t.logged), 'stop')
      write({
        type: 'message_end',
        message: { role: 'assistant', content: t.display, timestamp: t.stamp, stopReason: 'stop' }
      })
    }
    t.text = t.display = ''
    t.logged = 0
    t.stamp = Date.now()
    log.ask(item.prompt, current.images, row.model, levelOf(row, effort), scope(row.model))
    write({ type: 'message_end', message: { role: 'user', content: item.prompt, timestamp: t.stamp } })
    void steer(t)
  }

  // Orca 按提交顺序将用户回显与等待中的输入配对。入队只应答，真正轮到时才回显和写记录。
  function begin(prompt: string, images: Image[], packet?: Packet) {
    if (!row || closed) return
    const t: Turn = {
      managing: prompt.trim() === manageCommand,
      prompt,
      images,
      stamp: Date.now(),
      sending: false,
      cancelling: false,
      text: '',
      display: '',
      asked: false,
      logged: 0,
      tools: new Map()
    }
    turn = t
    if (packet) write({ type: 'agent_start' })
    write({ type: 'message_end', message: { role: 'user', content: prompt, timestamp: t.stamp } })
    if (packet) reply(packet, { disposition: 'started' })
    const selected = row
    if (packet) void run(t, selected, effort)
    else
      queueMicrotask(() => {
        if (t === turn && !closed) void run(t, selected, effort)
      })
  }

  // 子任务的状态由 Orca 显示在聊天上方，格式与 Pi 的子任务扩展相同。
  function roster(e: Extract<NativeEvent, { type: 'agents' }>) {
    subagents = new Set(e.running.map(({ id }) => id))
    write({
      type: 'extension_ui_request',
      id: randomUUID(),
      method: 'setStatus',
      statusKey: 'orca-subagents',
      statusText: JSON.stringify({
        subagents: e.running.map(({ id, name, startedAt }) => ({
          id,
          state: 'working',
          startedAt,
          description: name
        })),
        ended: e.ended
      })
    })
  }

  // 只报告活动状态。中心没有提供摘要或压缩前后用量，不能构造压缩记录或触发 Pi 重试。
  function endCompaction(t: Turn, aborted = true) {
    if (!t.compacting) return
    t.compacting = false
    write({ type: 'compaction_end', aborted, willRetry: false })
  }

  // 只报告上游已经在做的重试。活动结束时清除提示，结果由本轮结算。
  function endRetry(t: Turn) {
    if (!t.retrying) return
    const { attempt } = t.retrying
    t.retrying = undefined
    write({ type: 'auto_retry_end', success: true, ...(attempt && { attempt }) })
  }

  function finish(t: Turn, result: string, error = '', usageLimited = false) {
    permissions.clear()
    endRetry(t)
    endCompaction(t)
    turn = undefined
    if (subagents.size)
      roster({
        type: 'agents',
        running: [],
        ended: Object.fromEntries([...subagents].map((id) => [id, 'aborted'] as const))
      })
    const stopReason = t.cancelling ? 'aborted' : error ? 'error' : 'stop'
    // Orca 收到结算后会立即核对记录，必须先写完。
    ask(t, [])
    if (!t.managing)
      log?.finish(
        t.text ? t.text.slice(t.logged) : result,
        stopReason,
        stopReason === 'error' ? error.slice(0, 1000) : undefined,
        usageLimited
      )
    if (log?.failed && !warned) {
      warned = true
      note('聊天记录无法写入磁盘。对话可以继续，但关闭窗口后不能恢复。')
    }
    write({
      type: 'message_end',
      message: {
        role: 'assistant',
        timestamp: t.stamp,
        content: t.cancelling || !result || result === t.text ? t.display : result,
        stopReason,
        ...(stopReason === 'error' && { errorMessage: error.slice(0, 1000) })
      }
    })
    write({ type: 'turn_end' })
    if (!t.cancelling && !error && pending.length) {
      const next = pending.shift()!
      held -= next.bytes
      return begin(next.prompt, next.images)
    }
    // 终止时不能把未交付的消息留给下一次发送，也不能让宿主拿它们匹配新消息。
    for (const item of drain()) {
      const timestamp = Date.now()
      if (row) log?.ask(item.prompt, [], row.model, levelOf(row, effort), scope(row.model))
      log?.finish('', 'aborted')
      write({ type: 'message_end', message: { role: 'user', content: item.prompt, timestamp } })
      write({
        type: 'message_end',
        message: { role: 'assistant', content: '', stopReason: 'aborted', timestamp }
      })
      write({ type: 'turn_end' })
    }
    write({ type: 'agent_end' })
    write({ type: 'agent_settled', aborted: t.cancelling })
  }

  function close() {
    if (closed) return
    permissions.clear()
    closed = true
    if (turn) {
      endRetry(turn)
      endCompaction(turn)
    }
    turn = undefined
    drain()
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
      openedForMenu = undefined
      if (t?.managing && e.revoked) finish(t, '已撤销完全访问。')
      else if (t) finish(t, '', e.text || '中心会话已结束，请重新发送。')
      return
    }
    if (!t || !t.sending) return
    if (e.type === 'approvalEnd') return permissions.settled(e.id, e.result)
    if (e.type === 'approval') {
      if (!t.cancelling) permissions.approval(e.ask, e.root)
      return
    }
    if (e.type === 'steering') return steering(t, e)
    if (e.type === 'responseWait') {
      if (e.phase !== 'retrying') return endRetry(t)
      if (!owner || t.cancelling || t.compacting) return
      const { attempt, maxAttempts } = e
      if (t.retrying && t.retrying.attempt === attempt && t.retrying.maxAttempts === maxAttempts) return
      t.retrying = { attempt, maxAttempts }
      const detail = attempt
        ? '第 ' + attempt + ' 次重试' + (maxAttempts ? '，最多 ' + maxAttempts + ' 次' : '')
        : ''
      write({
        type: 'auto_retry_start',
        ...(attempt && { attempt }),
        ...(maxAttempts && { maxAttempts }),
        errorMessage: agentNames[owner] + ' 正在重试' + (detail ? '，' + detail : '')
      })
      return
    }
    if (e.type === 'compaction') {
      if (e.phase !== 'started') {
        endCompaction(t, e.phase === 'aborted')
        if (e.phase === 'completed') void steer(t)
        return
      }
      if (owner !== 'codex' || t.cancelling || t.compacting) return
      endRetry(t)
      t.compacting = true
      write({ type: 'compaction_start' })
      return
    }
    if (e.type === 'agents') return roster(e)
    if (e.type === 'complete') return finish(t, e.text)
    if (e.type === 'failure') {
      const limited = !t.cancelling && owner === 'codex' && e.reason === 'usageLimitExceeded'
      if (limited) {
        // 仅释放此窗口的中心连接。等用户再次发送时再接入，不重放失败轮或队列。
        owned = false
        owner = undefined
        target.stop()
      }
      return finish(t, '', e.text || '中心模型请求失败。', limited)
    }
    if (t.cancelling) return
    if (e.type === 'command' || (e.type === 'delta' && e.text.trim())) endRetry(t)
    if (e.type === 'delta' && e.text) {
      // Codex 按消息编号分段，子任务的命令可能夹在同一句话里。
      const afterStep = owner !== 'codex' && t.logged === t.text.length
      const delta = afterStep ? paragraphGap(t.text, e.text) + e.text : e.text
      if (!t.text)
        write({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: t.stamp } })
      t.text += e.text
      t.display += delta
      write({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta }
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
        step(t, 'bash', e.text, text, e.status !== 'completed')
      }
    } else if (e.type === 'tool' && e.text) {
      note(e.text)
      if (!e.notice) step(t, '工作机', '', e.text)
    }
  }

  function step(t: Turn, tool: string, input: string, output: string, failed = false) {
    log?.step(t.text.slice(t.logged), { tool, input, output }, failed)
    t.logged = t.text.length
  }

  // 按张数分摊总量，超出的先缩小。大图即使放得下也缩小，避免拖慢每一轮。
  async function fit(images: Image[], room = imageLimit.total) {
    const max = Math.floor(Math.min(imageLimit.each, room / images.length))
    const result: Image[] = []
    for (const image of images) {
      const large = image.data.length > Math.min(max, 1024 * 1024)
      const next = (large && (await place.shrink?.(image, max))) || image
      if (next.data.length > max) throw Error(tooLarge)
      result.push(next)
    }
    return result
  }

  // 中心没有这段上下文时，最近几张图片也一起带上。
  async function earlierImages(exchanges: Exchange[], room: number) {
    const found: Image[] = []
    for (const { user, images } of [...exchanges].reverse())
      for (const image of [...images, ...readAttachments(user, 0).images].reverse()) {
        if (found.length === 4) return found
        // 放不下的早先图片不影响当前消息。
        const [next] = await fit([image], room / 4).catch(() => [])
        if (next) found.unshift(next)
      }
    return found
  }

  // 中心缺少的早先对话。exchanges 只含当前消息之前的部分。
  async function background(
    exchanges: Exchange[],
    used: number,
    viewable: boolean,
    small: boolean,
    extended: boolean
  ) {
    if (!exchanges.length) return { context: '', images: [] }
    if (!extended) {
      const budget = Math.min(12000, legacyTextLimit - used - 40)
      const size = (text: string) => text.length
      return { context: transcript(exchanges, budget, { steps: false, size }), images: [] }
    }
    const images = viewable ? await earlierImages(exchanges, imageLimit.total - used) : []
    const intro = images.length
      ? `The first ${images.length} attached image(s) belong to the earlier conversation.\n`
      : ''
    const context = transcript(exchanges, small ? 32 * 1024 : contextLimit - 200, {
      steps: true,
      size: (text) => Buffer.byteLength(text),
      expand: (user) => user + readAttachments(user, 6000, false).text
    })
    return { context: context && context + intro, images }
  }

  function prepare(prompt: string, small: boolean, extended: boolean, viewable: boolean) {
    const text = prompt.trim() ? prompt : '[image]'
    const files = attachedPaths(prompt).length
      ? readAttachments(
          prompt,
          Math.min(small ? 40000 : 300000, (extended ? textLimit : legacyTextLimit) - text.length),
          extended && viewable
        )
      : { text: '', images: [] }
    return { message: text + files.text, files: files.images }
  }

  async function run(t: Turn, { model, images: viewable = false }: BridgeModel, level?: string) {
    let opening = false
    const previous = { owner, origin }
    try {
      const actual = route(model)
      if (!actual || !log) throw Error(unavailable)
      const extended = supportsChat(model)
      const source = scope(model)
      const images = t.images.length ? await fit(t.images) : []
      if (t !== turn) return
      ask(t, images)
      if (t.cancelling) return finish(t, '')
      const { agent } = actual
      const small = compact.includes(agent)
      const { message, files } = prepare(t.prompt, small, extended, viewable)
      const attached = files.length ? await fit([...images, ...files]) : images
      if (t !== turn) return
      if (t.cancelling) return finish(t, '')
      let extra: Extra = { images: attached }
      let whole = message
      const same = owned && owner === agent && origin === source
      const access = same ? target.access?.() : undefined
      const change =
        access && !access.fullAccess && (access.scope === 'session' || access.scope === 'project')
      const reopen = change && !t.managing && target.reopen
      const menu = () =>
        permissions.manage((text) => {
          if (t === turn) finish(t, text)
        })
      if (same && t.managing) return menu()
      if (!same || reopen || openedForMenu) {
        opening = owned = true
        // 切换来源期间取消权限菜单时，不能把旧中心标记留给新连接。
        owner = undefined
        origin = undefined
        // 每份记录对应中心的一个 Codex 会话。换用其他服务后再换回来，仍接着用它。
        const thread =
          agent === 'codex' && extended && log.thread?.source === source ? log.thread : undefined
        const ready = reopen
          ? await reopen(actual.model, thread?.id)
          : same && openedForMenu?.model === actual.model
            ? openedForMenu
            : await target.open(actual.model, agent, thread?.id, actual.source)
        if (t !== turn) return
        opening = false
        owner = agent
        origin = source
        openedForMenu = t.managing ? ready : undefined
        if (ready.model !== actual.model) {
          owned = false
          owner = undefined
          openedForMenu = undefined
          target.stop()
          return finish(t, '', unavailable)
        }
        if (t.cancelling) return finish(t, '')
        if (t.managing) return menu()
        const fresh = !!thread && ready.resumed === false
        // 中心的会话与权限绑定，切换后总是新建，不是恢复失败。
        if (change) note('已按新权限重新启动会话' + (fresh ? '，将从本机记录补充可用的上下文。' : '。'))
        const from = ready.resumed && thread ? thread.seen : 0
        if (ready.thread) log.link(ready.thread, source)
        const missing = log.exchanges.slice(from, -1).filter((entry) => entry.source === source)
        const used = extended ? imageSize(attached) : message.length
        const { context, images: earlier } = await background(missing, used, viewable, small, extended)
        if (t !== turn) return
        if (t.cancelling) return finish(t, '')
        if (agent === 'codex' && ready.accountChanged)
          note('当前账号额度已用尽，已切换至其他可用账号，正在继续任务。')
        else if (fresh && ready.toolsChanged)
          note('工作机编辑工具已变更，已新建会话，将从本机记录补充可用的上下文。')
        else if (fresh && !change) note('中心未能恢复原会话，已新建会话，将从本机记录补充可用的上下文。')
        extra = { images: [...earlier, ...attached].slice(-imageLimit.count), context }
        if (!extended) whole = withContext(message, context)
      }
      t.sending = true
      await target.send(whole, actual.effort ?? level, actual.model, extended ? extra : undefined)
    } catch (e) {
      if (t !== turn) return
      // 会话数已达上限等原因会使 open 失败。保留 RPC，供 Orca 结算后在此窗口重试。
      if (opening) {
        // 没有换成新会话时，原会话仍归当前窗口使用。
        owned = !!target.access?.()
        owner = owned ? previous.owner : undefined
        origin = owned ? previous.origin : undefined
        openedForMenu = undefined
      }
      const known = e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)
      finish(t, '', known ? e.message : '设备桥未能发送，请检查中心连接和项目授权。')
    }
  }
  function receive(input: unknown) {
    if (closed || !input || typeof input !== 'object' || Array.isArray(input)) return
    const p = input as Packet
    if (typeof p.type !== 'string' || (p.id !== undefined && typeof p.id !== 'string')) return
    if (p.type === 'extension_ui_response') {
      if (turn && !turn.cancelling) permissions.receive(p)
      return
    }
    if (invalid || !row || !opts || !log) return reply(p, {}, invalid || unavailable)
    switch (p.type) {
      case 'get_state':
        return reply(p, {
          sessionId: log.id,
          sessionFile: log.path,
          model: models[rows.indexOf(row)],
          thinkingLevel: levelOf(row, effort),
          isStreaming: !!turn,
          isCompacting: !!turn?.compacting,
          autoCompactionEnabled: false,
          pendingMessageCount: pending.length
        })
      case 'get_available_models':
        return reply(p, { models })
      case 'get_commands':
        return reply(p, {
          commands: target.access
            ? [
                {
                  name: manageCommand.slice(1),
                  description: '查看和管理工作机执行权限',
                  source: 'extension'
                }
              ]
            : []
        })
      case 'get_entries': {
        const since = typeof p.since === 'string' ? p.since : undefined
        let found
        try {
          found = log.entries(since)
        } catch {
          return reply(p, {}, '聊天记录已损坏或被移走。')
        }
        return found ? reply(p, found) : reply(p, {}, 'Entry not found: ' + since)
      }
      case 'get_session_stats':
        return reply(p, { sessionId: log.id, sessionFile: log.path })
    }
    if (opts.catalog) return reply(p, {}, '模型探测不能启动 Pi 会话。')
    if (p.type === 'clear_queue') {
      const submitted = turn?.steering?.submitted
      if (turn && !submitted) turn.steering = undefined
      const items = submitted ? pending.splice(1) : drain()
      if (submitted) held = pending[0].bytes
      return reply(p, {
        steering: items.filter((item) => item.behavior === 'steer').map((item) => item.prompt),
        followUp: items.filter((item) => item.behavior === 'followUp').map((item) => item.prompt)
      })
    }
    if (p.type === 'abort') {
      if (turn?.cancelledAt && Date.now() - turn.cancelledAt > forceAfter) {
        // 智能体没有答复取消，用户再次停止时直接结束会话，窗口保留。
        target.stop()
        owned = false
        owner = undefined
        origin = undefined
        openedForMenu = undefined
        finish(turn, '')
      } else if (turn && !turn.cancelling) {
        turn.cancelling = true
        turn.cancelledAt = Date.now()
        permissions.clear()
        endRetry(turn)
        endCompaction(turn)
        // 会话还没有就绪时直接放弃接入，不必等上游答复。
        if (!owner && owned) {
          target.stop()
          owned = false
          openedForMenu = undefined
        } else if (turn.sending) target.cancel()
        if (turn.managing) finish(turn, '')
      }
      return reply(p)
    }
    if (p.type === 'set_session_name') {
      const name = typeof p.name === 'string' ? p.name.trim().slice(0, 200) : ''
      if (!name) return reply(p, {}, '名称不能为空。')
      log.rename(name)
      return reply(p)
    }
    const behavior =
      p.type === 'steer'
        ? 'steer'
        : p.type === 'follow_up'
          ? 'followUp'
          : p.type === 'prompt'
            ? p.streamingBehavior
            : undefined
    if (turn && (turn.cancelling || (behavior !== 'steer' && behavior !== 'followUp')))
      return reply(p, {}, '请等当前 Pi 请求完成后再操作。')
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
      if (ignoresLevel(row, p.level)) return reply(p)
      const next = effortFor(row, p.level)
      if (!next) return reply(p, {}, unavailable)
      effort = next
      return reply(p)
    }
    if (p.type !== 'prompt' && p.type !== 'steer' && p.type !== 'follow_up')
      return reply(p, {}, '设备桥不支持此 Pi 操作。')
    const { message, images = [] } = p
    const extended = supportsChat(row.model)
    const limit = extended ? textLimit : legacyTextLimit
    if (typeof message !== 'string' || !Array.isArray(images) || !(message.trim() || images.length))
      return reply(p, {}, '消息无效，请重新输入。')
    if (
      message.trim().startsWith(manageCommand) &&
      (message.trim() !== manageCommand || images.length || turn || p.type !== 'prompt')
    )
      return reply(p, {}, '请在空闲时单独发送 /bridge-permissions，不带参数或附件。')
    if (turn?.managing) return reply(p, {}, '请先完成或关闭工作机权限管理。')
    if (message.length > limit) return reply(p, {}, '消息过长，最多 ' + limit + ' 个字符。')
    if (images.length) {
      if (!extended) return reply(p, {}, oldCenter)
      if (!row.images) return reply(p, {}, noImages)
      if (images.length > imageLimit.count)
        return reply(p, {}, '一次最多发送 ' + imageLimit.count + ' 张图片。')
      if (!images.every(isImage))
        return reply(p, {}, '图片格式不受支持，请使用 PNG、JPEG、GIF 或 WebP。')
    }
    const snapshot = images.map(({ mimeType, data }) => ({ mimeType, data }))
    if (turn && (behavior === 'steer' || behavior === 'followUp')) {
      const bytes = Buffer.byteLength(message) + imageSize(snapshot)
      if (pending.length >= queueLimit || held + bytes > queueBytes)
        return reply(p, {}, '当前聊天的消息队列已满，请稍后重试。')
      pending.push({ prompt: message, images: snapshot, behavior, bytes })
      held += bytes
      void steer(turn)
      return reply(p, { disposition: 'queued' })
    }
    begin(message, snapshot, p)
  }
  return {
    receive,
    event,
    close,
    forget: () => {
      if (turn) {
        turn.steering = undefined
        turn.steerTurn = undefined
      }
      drain()
      log?.forget()
    }
  }
}
