import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { WorkTools } from '../antigravity/work.ts'
import { isWorkTool } from '../antigravity/mcp.ts'
import type { NativeEvent } from '../native/types.ts'
import type { Provider, Session } from '../protocol.ts'
import type { CodexEvent } from './api.ts'
import { record, safeId } from './center.ts'
import { commandEvent } from './commands.ts'
import { prepareEdit } from './edit.ts'
import { LocalExecutor, type Ask } from './executor.ts'
import { within } from './platform.ts'

export type Ready = { model: string; effort?: string }
export type ConversationOptions = {
  project: { name: string; path: string }
  model: string
  label?: string
  agent: Provider
  fullAccess: boolean
  event: (event: NativeEvent) => void
  // 会话结束，且不是由 stop() 的调用方主动结束的。
  ended: (reason: string) => void
}
type Channel = {
  binary: string
  send: (packet: Record<string, unknown>) => void
  changed: () => void
  closed: () => void
}

// 沿用旧版中心能识别的标记。没有标记代表 Codex。
export const serviceFlag = (id: Provider) =>
  id === 'codex' ? {} : id === 'antigravity' ? { agy: true } : { agent: id }

// 一个窗口在中心的会话，以及它在本机的执行器和审批。权限和项目在启动时固定。
export class Conversation {
  readonly view: Session
  readonly ready: Promise<Ready>
  private readonly options: ConversationOptions
  private readonly channel: Channel
  private resolve!: (ready: Ready) => void
  private reject!: (error: Error) => void
  private executor?: LocalExecutor
  private work?: WorkTools
  private turn = ''
  private timer?: NodeJS.Timeout
  private decision?: (ok: boolean) => void
  private approvalTimer?: NodeJS.Timeout
  private cancelling = false
  private ended = false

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
    const { project, model, agent, fullAccess } = this.options
    const workspace = project.path
    const active = () => !this.ended && !this.cancelling && this.view.status === 'busy'
    const { binary } = this.channel
    try {
      // Codex 自带执行器协议，其余服务只使用设备桥的四项工具。
      if (agent !== 'codex')
        this.work = new WorkTools({
          binary,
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
          binary,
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
          failed: (why) => this.fail(why)
        })
      this.timer = setTimeout(() => this.fail('等待中心启动超时。'), 50000)
      this.transmit({
        kind: 'start',
        workspace,
        model,
        fullAccess,
        nativeControls: true,
        ...serviceFlag(agent)
      })
    } catch {
      this.fail('无法启动本机执行器或连接中心。')
    }
  }

  private transmit(data: Record<string, unknown>) {
    if (this.ended) throw Error('当前会话已结束。')
    this.channel.send({ ...data, sid: this.view.id })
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
      this.handle(packet.event as CodexEvent | { type: 'usageWait'; seconds: number; text: string })
    } catch {
      this.fail('收到无法核对的会话信息，已安全断开。')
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
      !isWorkTool(tool)
    )
      return
    const reply = (output: string, error: boolean) => {
      if (this.ended || turn !== this.turn || this.cancelling) return
      try {
        this.transmit({ kind: 'agyResult', turn, id, output, error })
      } catch {
        this.fail('工具响应发送失败。')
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
        return this.fail('中心未确认所选访问权限，请将两端升级到同一版本。')
      clearTimeout(this.timer)
      view.status = 'ready'
      view.model = String(e.model).slice(0, 120)
      this.resolve({ model: view.model, effort: e.effort })
      this.channel.changed()
      return
    }
    if (view.status !== 'busy') {
      if (e.type === 'failure') return this.fail(e.text)
      this.channel.changed()
      return
    }
    if ((this.work || view.fullAccess) && (e.type === 'approval' || e.type === 'edit'))
      return this.fail('权限协议不一致，已停止完全访问。')
    if (e.type === 'edit') return this.edit(e)
    if (e.type === 'approval') return this.command(e)
    if (!('text' in e) || typeof e.text !== 'string') throw Error()
    if (e.type === 'command') {
      const event = commandEvent(e)
      if (!event || !isAbsolute(event.cwd) || !within(view.path, event.cwd)) throw Error()
      this.options.event(event)
      return
    }
    const settled = e.type === 'complete' || e.type === 'failure'
    // 先回到空闲再通知窗口，窗口收到结算后可能立即发出下一条消息。
    if (settled) this.finishTurn()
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

  private ask(a: Ask, answer: (ok: boolean) => void) {
    if (this.view.status !== 'busy' || this.cancelling || this.decision) return answer(false)
    this.view.approval = a
    this.options.event({
      type: 'tool',
      text: '等待工作机确认，请打开「个人设备桥」侧栏核对并批准或拒绝。'
    })
    this.decision = answer
    this.approvalTimer = setTimeout(() => {
      try {
        this.approve(a.id, false)
      } catch {
        this.fail('审批过期。')
      }
    }, 90000)
    this.channel.changed()
  }

  approve(id: string, accept: boolean) {
    if (this.view.approval?.id !== id || !this.decision) throw Error('该审批已经失效。')
    clearTimeout(this.approvalTimer)
    const answer = this.decision
    this.decision = undefined
    this.view.approval = null
    answer(accept === true)
    this.channel.changed()
  }

  private finishTurn() {
    this.turn = ''
    this.work?.cancel()
    this.cancelling = false
    this.executor?.turn(false)
    clearTimeout(this.approvalTimer)
    this.decision = undefined
    delete this.view.waitSeconds
    this.view.status = 'ready'
    this.view.approval = null
  }

  send(text: string, effort?: string, model?: string, label?: string) {
    const { view } = this
    if (this.ended || view.status !== 'ready') throw Error('会话未就绪，请稍后重试。')
    if (!text.trim() || text.length > 24000) throw Error('消息长度需为 1 到 24000 字符。')
    this.transmit({
      kind: 'prompt',
      text,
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
    if (this.view.status !== 'busy' || this.cancelling) return
    this.cancelling = true
    this.work?.cancel()
    this.executor?.turn(false)
    const a = this.view.approval
    if (a) this.approve(a.id, false)
    this.transmit({ kind: 'cancel' })
  }

  // 会话自行结束，需要告知窗口。
  private fail(reason: string) {
    if (this.ended) return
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
    this.ended = true
    clearTimeout(this.timer)
    clearTimeout(this.approvalTimer)
    this.decision = undefined
    this.view.approval = null
    this.turn = ''
    this.work?.close()
    this.executor?.close()
    this.reject(Error(reason || 'Pi Chat 已关闭。'))
    this.channel.closed()
  }
}
