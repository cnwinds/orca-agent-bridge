import { randomUUID } from 'node:crypto'
import { knownCode, type Code, type Diagnostics, type Trace } from './diagnostics.ts'
import { isAbsolute } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { WorkTools } from '../antigravity/work.ts'
import { isWorkTool } from '../antigravity/mcp.ts'
import { isWorkOp } from './work-ops.ts'
import type { NativeEvent, Opened } from '../native/types.ts'
import type { Provider, Session } from '../protocol.ts'
import type { AgentsEvent, CodexEvent } from './api.ts'
import { record, safeId } from './center.ts'
import { commandEvent } from './commands.ts'
import { prepareEdit } from './edit.ts'
import { LocalExecutor, type Ask } from './executor.ts'
import { legacyTextLimit, textLimit, type Extra, type Image } from './input.ts'
import { within } from './platform.ts'

export type ConversationOptions = {
  diagnostics?: Diagnostics
  project: { name: string; path: string }
  model: string
  label?: string
  agent: Provider
  fullAccess: boolean
  // 中心支持图片、长文本、恢复会话和子任务状态。
  chat: boolean
  // 要恢复的 Codex 会话。
  thread?: string
  event: (event: NativeEvent) => void
  // 会话结束，且不是由 stop() 的调用方主动结束的。
  ended: (reason: string) => void
}
type Channel = {
  binary: string
  runtimeError?: string
  send: (packet: Record<string, unknown>) => void
  backlog: () => number
  changed: () => void
  closed: () => void
}

// 连接最多积压 16 MiB，每张图片不超过一帧。
const maxBacklog = 4 * 1024 * 1024
const maxAsks = 32

// 沿用旧版中心能识别的标记。没有标记代表 Codex。
export const serviceFlag = (id: Provider) =>
  id === 'codex' ? {} : id === 'antigravity' ? { agy: true } : { agent: id }

// 子任务的名称由模型给出，只保留显示需要的字段。
function roster({ running, ended }: AgentsEvent): AgentsEvent {
  if (!Array.isArray(running) || !record(ended)) throw Error()
  const id = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
  return {
    type: 'agents',
    running: running.slice(0, 64).map((row) => {
      if (!record(row) || !id(row.id)) throw Error()
      return {
        id: row.id,
        name: String(row.name)
          .replace(/[\x00-\x1f\x7f]/g, ' ')
          .slice(0, 80),
        startedAt: Number(row.startedAt) || 0
      }
    }),
    ended: Object.fromEntries(
      Object.entries(ended).filter(
        ([key, value]) => id(key) && ['completed', 'failed', 'aborted'].includes(value)
      )
    )
  }
}

// 一个窗口在中心的会话，以及它在本机的执行器和审批。权限和项目在启动时固定。
export class Conversation {
  readonly view: Session
  readonly ready: Promise<Opened>
  private readonly options: ConversationOptions
  private readonly channel: Channel
  private resolve!: (ready: Opened) => void
  private reject!: (error: Error) => void
  private executor?: LocalExecutor
  private work?: WorkTools
  private turn = ''
  private timer?: NodeJS.Timeout
  // 依次交给用户确认，只有第一项显示在侧栏。
  private asks: { ask: Ask; answer: (ok: boolean, expired?: boolean) => void }[] = []
  private approvalTimer?: NodeJS.Timeout
  private attaching = false
  private cancelling = false
  private ended = false
  private trace?: Trace

  constructor(options: ConversationOptions, channel: Channel) {
    this.options = options
    this.channel = channel
    const { project, model, label, agent, fullAccess } = options
    this.view = {
      id: randomUUID(),
      project: project.name,
      path: project.path,
      agent,
      model,
      ...(label && { label }),
      status: 'starting',
      fullAccess,
      approval: null
    }
    this.ready = new Promise((resolve, reject) => {
      this.resolve = resolve
      this.reject = reject
    })
    // 窗口可能在就绪前关闭，此时没有人等待结果。
    this.ready.catch(() => {})
  }

  start() {
    const { project, model, agent, fullAccess, chat, thread } = this.options
    this.trace = this.options.diagnostics?.begin('work', 'start', { agent, model })
    const workspace = project.path
    const active = () => !this.ended && !this.cancelling && this.view.status === 'busy'
    const channel = this.channel
    try {
      if (agent === 'codex' && !channel.binary)
        return this.fail(
          channel.runtimeError || '工作机执行器尚未就绪，请在运行环境中检查修复 Codex。',
          'EXECUTOR_FAILED'
        )
      // 结构化操作只向有对应适配器的会话开放。
      if (agent !== 'codex')
        this.work = new WorkTools({
          get binary() {
            return channel.binary
          },
          workspace,
          fullAccess,
          active,
          request: (a, answer) => (active() ? this.ask(a, answer) : answer(false)),
          event: (e) => {
            if (active()) this.options.event(e)
          }
        })
      else
        this.executor = new LocalExecutor({
          binary: channel.binary,
          workspace,
          fullAccess,
          active,
          trace: (text) => {
            if (!this.ended && !text.startsWith('执行命令 · '))
              this.options.event({ type: 'tool', text })
          },
          publish: (data) => {
            if (!this.ended) this.transmit({ kind: 'result', data })
          },
          request: (a, answer) => (this.ended ? answer(false) : this.ask(a, answer)),
          failed: (why) => this.fail(why, 'EXECUTOR_FAILED')
        })
    } catch {
      return this.fail(
        agent === 'codex' ? '工作机无法启动本机 Codex 执行器。' : '工作机无法初始化项目工具。',
        'EXECUTOR_FAILED'
      )
    }
    this.timer = setTimeout(
      () => this.fail('等待中心启动超时。', 'TIMEOUT'),
      this.options.agent === 'codex' ? 65000 : 50000
    )
    try {
      this.transmit({
        kind: 'start',
        ...(this.trace && { ref: this.trace.ref }),
        workspace,
        model,
        fullAccess,
        nativeControls: true,
        ...((agent === 'cursor' || agent === 'dsh') && { tools: 2 }),
        ...(chat && { chat: 1, ...(thread && { thread }) }),
        ...serviceFlag(agent)
      })
    } catch {
      this.fail('无法向中心发送启动请求，请检查连接。', 'CONNECTION_LOST')
    }
  }

  private transmit(data: Record<string, unknown>) {
    if (this.ended) throw Error('当前会话已结束。')
    try {
      this.channel.send({ ...data, sid: this.view.id })
    } catch (e) {
      this.trace?.fail('CONNECTION_LOST', { stoppedBy: 'peer' })
      throw e
    }
  }

  receive(packet: Record<string, unknown>) {
    if (this.ended) return
    try {
      if (packet.kind === 'agyTool') return this.tool(packet)
      if (packet.kind === 'exec') {
        if (this.work) throw Error()
        this.executor?.receive(packet.request)
        return
      }
      if (packet.kind !== 'event' || !record(packet.event)) throw Error()
      if ((packet.event.type === 'closed' || packet.event.type === 'failure') && this.trace) {
        const d = packet.diagnostic
        if (record(d) && d.ref === this.trace.ref && knownCode(d.code)) {
          this.trace.fail(d.code, { canContinue: packet.event.type === 'failure' })
        } else {
          // 老中心没有记录这个编号，只在本机记账，保持原有提示。
          this.trace.fail(packet.event.type === 'closed' ? 'SESSION_FAILED' : 'REQUEST_FAILED', {
            canContinue: packet.event.type === 'failure'
          })
          this.trace = undefined
        }
      }
      this.handle(packet.event as CodexEvent | { type: 'usageWait'; seconds: number; text: string })
    } catch {
      this.fail('收到无法核对的会话信息，已安全断开。', 'PROTOCOL_INVALID')
    }
  }

  private tool({ turn, id, tool, args }: Record<string, unknown>) {
    const work = this.work
    if (
      !work ||
      !this.turn ||
      this.turn !== turn ||
      this.cancelling ||
      this.view.status !== 'busy' ||
      !safeId(id) ||
      typeof tool !== 'string' ||
      (!isWorkTool(tool) &&
        !((this.options.agent === 'cursor' || this.options.agent === 'dsh') && isWorkOp(tool)))
    )
      return
    const reply = (output: string, error: boolean) => {
      if (this.ended || turn !== this.turn || this.cancelling) return
      this.trace?.note({ stage: 'tool', last: 'tool', tool, confirmed: !error })
      if (error) this.trace?.warn('TOOL_FAILED', { stage: 'tool', tool })
      try {
        this.transmit({ kind: 'agyResult', turn, id, output, error })
      } catch {
        this.fail('工具响应发送失败。', 'CONNECTION_LOST')
      }
    }
    void work.run(tool, args).then(
      (r) => reply(r, false),
      (e) =>
        reply(
          e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)
            ? e.message.slice(0, 500)
            : '工作机工具执行失败。',
          true
        )
    )
  }

  private handle(e: CodexEvent | { type: 'usageWait'; seconds: number; text: string }) {
    const { view } = this
    if (e.type === 'usageWait') {
      if (view.status === 'busy' && Number.isInteger(e.seconds) && e.seconds >= 0 && e.seconds <= 10) {
        if (e.seconds) view.waitSeconds = e.seconds
        else delete view.waitSeconds
        this.channel.changed()
      }
      return
    }
    if (e.type === 'closed') return this.fail(String(e.text).slice(0, 500))
    if (e.type === 'ready' && view.status === 'starting') {
      if ((e.fullAccess === true) !== view.fullAccess)
        return this.fail('中心未确认所选访问权限，请将两端升级到同一版本。', 'PROTOCOL_INVALID')
      clearTimeout(this.timer)
      view.status = 'ready'
      this.trace = undefined
      view.model = String(e.model).slice(0, 120)
      this.resolve({
        model: view.model,
        effort: e.effort,
        ...(e.accountChanged === true && { accountChanged: true as const }),
        ...(typeof e.thread === 'string' &&
          /^[A-Za-z0-9_-]{1,64}$/.test(e.thread) && { thread: e.thread, resumed: e.resumed === true })
      })
      this.channel.changed()
      return
    }
    if (view.status !== 'busy') {
      if (e.type === 'failure') return this.fail(e.text)
      this.channel.changed()
      return
    }
    if ((this.work || view.fullAccess) && (e.type === 'approval' || e.type === 'edit'))
      return this.fail('权限协议不一致，已停止完全访问。', 'PROTOCOL_INVALID')
    if (e.type === 'edit') return this.edit(e)
    if (e.type === 'approval') return this.command(e)
    if (e.type === 'agents') return this.options.event(roster(e))
    if (!('text' in e) || typeof e.text !== 'string') throw Error()
    if (e.type === 'command') {
      const event = commandEvent(e)
      if (!event || !isAbsolute(event.cwd) || !within(view.path, event.cwd)) throw Error()
      this.options.event(event)
      return
    }
    const settled = e.type === 'complete' || e.type === 'failure'
    if (e.type === 'failure' && this.trace) e = { ...e, text: this.describe(e.text, 'REQUEST_FAILED') }
    // 先回到空闲再通知窗口，窗口收到结算后可能立即发出下一条消息。
    if (settled) {
      this.finishTurn()
      this.trace = undefined
    }
    if (settled || e.type === 'delta' || e.type === 'tool') this.options.event(e)
    if (settled) this.channel.changed()
  }

  private edit(e: Extract<CodexEvent, { type: 'edit' }>) {
    const { path } = this.view
    const reply = (accept: boolean) => this.transmit({ kind: 'approve', id: e.id, accept })
    try {
      const edit = prepareEdit(path, e)
      this.ask(
        {
          kind: 'edit',
          id: randomUUID(),
          cwd: path,
          command: edit.preview,
          reason: '仅此处改动。确认时重新检查路径和原文。'
        },
        (ok) => {
          if (ok) {
            try {
              edit.apply()
              this.options.event({ type: 'tool', text: '已写入 ' + e.path })
            } catch {
              this.options.event({ type: 'tool', text: '目标已更改或无法写入，修改未应用。' })
              ok = false
            }
          }
          reply(ok)
        }
      )
    } catch (err) {
      this.options.event({
        type: 'tool',
        text:
          err instanceof Error && /[\u4e00-\u9fff]/.test(err.message)
            ? err.message
            : '文件不符合修改要求。'
      })
      reply(false)
      this.channel.changed()
    }
  }

  private command({ id, command, cwd, reason }: Extract<CodexEvent, { type: 'approval' }>) {
    if (
      typeof id !== 'string' ||
      typeof command !== 'string' ||
      typeof cwd !== 'string' ||
      !isAbsolute(cwd) ||
      !within(this.view.path, cwd) ||
      command.length > 6000 ||
      !command.trim() ||
      /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(command + cwd)
    )
      return this.transmit({ kind: 'approve', id, accept: false })
    this.ask(
      { id: randomUUID(), cwd, command, reason: String(reason || '').slice(0, 512) },
      (accept) => {
        if (accept) this.executor?.allowOnce({ id, command, cwd, reason })
        this.transmit({ kind: 'approve', id, accept })
      }
    )
  }

  private ask(ask: Ask, answer: (ok: boolean, expired?: boolean) => void) {
    if (this.view.status !== 'busy' || this.cancelling || this.asks.length >= maxAsks)
      return answer(false)
    this.asks.push({ ask, answer })
    if (this.asks.length === 1) this.show()
  }

  private show() {
    const next = this.asks[0]
    if (!next) return
    const { ask } = next
    this.view.approval = ask
    this.options.event({
      type: 'tool',
      text: '等待工作机确认，请打开「个人设备桥」侧栏核对并批准或拒绝。',
      notice: true
    })
    this.approvalTimer = setTimeout(() => {
      try {
        this.approve(ask.id, false, true)
      } catch {
        this.fail('审批过期。', 'APPROVAL_TIMEOUT')
      }
    }, 90000)
    this.channel.changed()
  }

  approve(id: string, accept: boolean, expired = false) {
    const [current] = this.asks
    if (!current || this.view.approval?.id !== id) throw Error('该审批已经失效。')
    if (!accept)
      this.trace?.warn(expired ? 'APPROVAL_TIMEOUT' : 'APPROVAL_DENIED', {
        stage: 'approval',
        stoppedBy: expired ? 'timeout' : 'user',
        confirmed: false
      })
    clearTimeout(this.approvalTimer)
    this.asks.shift()
    this.view.approval = null
    current.answer(accept === true && expired !== true, expired === true)
    this.show()
    this.channel.changed()
  }

  private finishTurn() {
    this.turn = ''
    this.work?.cancel()
    this.cancelling = false
    this.executor?.turn(false)
    clearTimeout(this.approvalTimer)
    this.asks = []
    delete this.view.waitSeconds
    this.view.status = 'ready'
    this.view.approval = null
  }

  // 图片先于消息逐张发送。等积压降下来再发下一张，慢速网络也不会断开。
  async attach(images: readonly Image[]) {
    this.attaching = true
    try {
      for (const { mimeType, data } of images) {
        while (this.attaching && !this.ended && this.channel.backlog() > maxBacklog) await wait(25)
        if (!this.attaching) throw Error('已取消发送。')
        this.transmit({ kind: 'image', mimeType, data })
      }
    } finally {
      this.attaching = false
    }
  }

  send(text: string, effort?: string, model?: string, label?: string, extra: Extra = {}) {
    const { view } = this
    const { chat } = this.options
    const { images = [], context } = extra
    const limit = chat ? textLimit : legacyTextLimit
    if (this.ended || view.status !== 'ready') throw Error('会话未就绪，请稍后重试。')
    if (!text.trim() || text.length > limit) throw Error('消息长度需为 1 到 ' + limit + ' 字符。')
    this.trace = this.options.diagnostics?.begin('work', 'transmit', {
      agent: view.agent,
      model: model ?? view.model,
      effort
    })
    this.transmit({
      kind: 'prompt',
      ...(this.trace && { ref: this.trace.ref }),
      text,
      ...(images.length && { images: images.length }),
      ...(context && { context }),
      ...(this.work ? { turn: (this.turn = randomUUID()) } : {}),
      ...(effort ? { effort } : {}),
      ...(model ? { model } : {})
    })
    if (model && model !== view.model) {
      view.model = model
      delete view.effort
    }
    if (model && label) view.label = label
    if (effort) view.effort = effort
    view.status = 'busy'
    this.executor?.turn(true)
    this.channel.changed()
  }

  cancel() {
    if (this.attaching) {
      // 图片还没有发完，中心尚未开始处理，丢弃已经收到的部分即可。
      this.attaching = false
      return this.transmit({ kind: 'cancel' })
    }
    if (this.view.status !== 'busy' || this.cancelling) return
    this.trace?.fail('CANCELLED', { stoppedBy: 'user' })
    this.cancelling = true
    this.work?.cancel()
    this.executor?.turn(false)
    clearTimeout(this.approvalTimer)
    this.view.approval = null
    for (const { answer } of this.asks.splice(0)) answer(false)
    this.transmit({ kind: 'cancel' })
  }

  // 会话自行结束，需要告知窗口。
  disconnected() {
    this.trace?.fail('CONNECTION_LOST', { stoppedBy: 'peer' })
  }
  private describe(text: string, code: Code) {
    const diagnostic = this.trace?.fail(code)
    return diagnostic ? text.slice(0, 390) + ' [' + diagnostic.code + ' · ' + diagnostic.ref + ']' : text
  }
  private fail(reason: string, code: Code = 'SESSION_FAILED') {
    if (this.ended) return
    reason = this.describe(reason, code)
    this.stop(reason)
    this.options.ended(reason)
  }

  stop(reason = '') {
    if (this.ended) return
    try {
      this.transmit({ kind: 'stop' })
    } catch {
      /* 连接已断开时中心会自行结束会话。 */
    }
    this.trace?.fail('INTERRUPTED', { stoppedBy: 'unknown' })
    this.ended = true
    clearTimeout(this.timer)
    clearTimeout(this.approvalTimer)
    this.asks = []
    this.view.approval = null
    this.turn = ''
    this.work?.close()
    this.executor?.close()
    this.reject(Error(reason || 'Pi Chat 已关闭。'))
    this.channel.closed()
  }
}
