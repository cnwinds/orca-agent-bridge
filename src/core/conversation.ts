import { randomUUID } from 'node:crypto'
import { knownCode, type Code, type Diagnostics, type Trace } from './diagnostics.ts'
import { isAbsolute } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { ToolError, WorkTools } from '../antigravity/work.ts'
import { isWorkTool } from '../antigravity/mcp.ts'
import { isWorkOp } from './work-ops.ts'
import { beginTool, toolOutcome, safeTool, recordCommand, executorPacket } from './tool-diagnostic.ts'
import type { NativeEvent, Opened } from '../native/types.ts'
import { approvalTimeoutSeconds, type Provider, type Session } from '../protocol.ts'
import type { AgentsEvent, CodexEvent, CompactionEvent, EditFailure, ResponseWaitEvent } from './api.ts'
import { record, safeId } from './center.ts'
import { commandEvent } from './commands.ts'
import { prepareEdit, PreviewLimit } from './edit.ts'
import { systemCode } from './runtime-io.ts'
import { LocalExecutor, type Ask } from './executor.ts'
import { fitsSteer, legacyTextLimit, textLimit, type Extra, type Image } from './input.ts'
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
  // 本窗口当前是否已获准完全访问。中途授权或收回时，正在进行的这一轮随即生效。
  elevated?: () => boolean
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

// 积压低于这个值才继续发送下一张图片，避免长时间占满连接。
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
  private steering = false
  private steerId = ''
  private compactionSequence = 0
  private compactionTimer?: NodeJS.Timeout
  private waitSequence = 0
  private responseTimer?: NodeJS.Timeout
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

  // 有操作不受沙箱限制，收回授权时必须结束会话。
  get unrestricted() {
    return (
      this.view.fullAccess || this.executor?.unrestricted === true || this.work?.unrestricted === true
    )
  }

  start() {
    const { project, model, agent, fullAccess, elevated, chat, thread } = this.options
    this.trace = this.options.diagnostics?.begin('work', 'start', { agent, model, fullAccess })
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
          elevated,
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
          elevated,
          active,
          trace: (text) => {
            if (!this.ended && !text.startsWith('执行命令 · '))
              this.options.event({ type: 'tool', text })
          },
          publish: (data) => {
            if (!this.ended) {
              executorPacket(this.trace, data, false)
              this.transmit({ kind: 'result', data })
            }
          },
          request: (a, answer) => (this.ended ? answer(false) : this.ask(a, answer)),
          failed: (why) => this.fail(why, 'EXECUTOR_FAILED'),
          skipped: (code) => this.trace?.warn(code, { stage: 'exec' })
        })
    } catch {
      return this.fail(
        agent === 'codex' ? '工作机无法启动本机 Codex 执行器。' : '工作机无法初始化项目工具。',
        'EXECUTOR_FAILED'
      )
    }
    try {
      this.transmit({
        kind: 'start',
        ...(this.trace && { ref: this.trace.ref }),
        workspace,
        model,
        fullAccess,
        nativeControls: true,
        steer: 1,
        ...(agent === 'codex' && !fullAccess && { liveEdits: 1 }),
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
      if (packet.kind === 'accessQuery') {
        if (
          this.executor &&
          !this.view.fullAccess &&
          this.view.status === 'busy' &&
          !this.cancelling &&
          this.turn &&
          packet.turn === this.turn &&
          safeId(packet.id)
        )
          this.transmit({
            kind: 'accessResult',
            id: packet.id,
            turn: this.turn,
            fullAccess: this.options.elevated?.() === true
          })
        return
      }
      if (packet.kind === 'exec') {
        if (this.work) throw Error()
        executorPacket(this.trace, packet.request, true)
        this.executor?.receive(packet.request)
        return
      }
      if (packet.kind !== 'event' || !record(packet.event)) throw Error()
      if (packet.event.type === 'steering') {
        const { state, id } = packet.event
        const turn = this.turn
        if (!turn || packet.turn !== turn || this.cancelling || this.view.status !== 'busy') return
        if (state === 'ready' && !this.steering) {
          this.steering = true
          this.options.event({ type: 'steering', turn, state })
        } else if (
          this.steerId &&
          id === this.steerId &&
          (state === 'accepted' || state === 'deferred')
        ) {
          this.steerId = ''
          this.options.event({ type: 'steering', turn, state, id })
        }
        return
      }
      if (packet.event.type === 'responseWait') {
        if (this.turn && packet.turn === this.turn) this.responseWait(packet.event as ResponseWaitEvent)
        return
      }
      if (packet.event.type === 'compaction') {
        if (this.turn && packet.turn === this.turn) this.compaction(packet.event as CompactionEvent)
        return
      }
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
      // 无法识别的包只忽略这一个。
      this.trace?.warn('PROTOCOL_INVALID')
    }
  }

  private tool({ turn, id, tool, args }: Record<string, unknown>) {
    const work = this.work
    if (!work || !this.turn || this.cancelling || this.view.status !== 'busy') return
    const warn = (toolReason: string) =>
      this.trace?.warn('TOOL_SEQUENCE', {
        stage: 'tool',
        tool: safeTool(tool),
        toolPhase: 'invalid',
        toolReason,
        confirmed: false
      })
    if (this.turn !== turn) return warn('turn_mismatch')
    if (!safeId(id)) return warn('invalid_id')
    const send = (output: string, error: boolean, reason?: string) =>
      this.transmit({
        kind: 'agyResult',
        turn,
        id,
        output,
        error,
        ...(reason && { toolReason: reason })
      })
    if (
      typeof tool !== 'string' ||
      (!isWorkTool(tool) &&
        !((this.options.agent === 'cursor' || this.options.agent === 'dsh') && isWorkOp(tool)))
    ) {
      warn('unknown_tool')
      return send('工作机不支持该工具，没有执行。', true, 'unknown_tool')
    }
    this.clearResponseWait()
    const finish = beginTool(this.trace, tool, 'requested')
    const reply = (output: string, error: boolean, reason?: string) => {
      if (this.ended || turn !== this.turn || this.cancelling) return
      finish?.(reason ? { reason } : toolOutcome(tool, output, error))
      try {
        send(output, error, reason)
      } catch {
        // 连接已断开，由断开事件收尾。
        this.trace?.note({ stage: 'transmit', tool, toolPhase: 'failed', toolReason: 'connection_lost' })
      }
    }
    void work.run(tool, args).then(
      (r) => reply(r, false),
      (e) =>
        reply(
          e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)
            ? e.message.slice(0, 500)
            : '工作机工具执行失败。',
          true,
          e instanceof ToolError ? e.reason : undefined
        )
    )
  }

  private responseWait(event: ResponseWaitEvent) {
    const { view } = this
    const { phase, sequence } = event
    if (
      view.status !== 'busy' ||
      this.cancelling ||
      !Number.isSafeInteger(sequence) ||
      sequence <= this.waitSequence
    )
      return
    if (phase === 'cleared') {
      this.waitSequence = sequence
      this.clearResponseWait()
      return
    }
    const { elapsedSeconds, attempt, maxAttempts } = event
    if (
      view.compaction ||
      view.approval ||
      (phase !== 'waiting' && phase !== 'retrying') ||
      !Number.isSafeInteger(elapsedSeconds) ||
      elapsedSeconds < 0 ||
      (attempt !== undefined &&
        (phase !== 'retrying' || !Number.isSafeInteger(attempt) || attempt < 1)) ||
      (maxAttempts !== undefined &&
        (attempt === undefined || !Number.isSafeInteger(maxAttempts) || maxAttempts < attempt))
    )
      return
    this.waitSequence = sequence
    clearInterval(this.responseTimer)
    const initial = Math.max(view.responseWait?.elapsedSeconds ?? 0, elapsedSeconds)
    const status = {
      phase,
      elapsedSeconds: initial,
      ...(attempt !== undefined && { attempt }),
      ...(maxAttempts !== undefined && { maxAttempts })
    }
    view.responseWait = status
    const started = performance.now()
    const timer = setInterval(() => {
      if (this.responseTimer !== timer || !view.responseWait) return
      const seconds = initial + Math.floor((performance.now() - started) / 1000)
      if (seconds === view.responseWait.elapsedSeconds) return
      view.responseWait = { ...status, elapsedSeconds: seconds }
      this.channel.changed()
    }, 1000)
    this.responseTimer = timer
    timer.unref()
    this.channel.changed()
    this.options.event({ type: 'responseWait', ...status })
  }

  private clearResponseWait() {
    if (!this.view.responseWait) return
    clearInterval(this.responseTimer)
    this.responseTimer = undefined
    delete this.view.responseWait
    this.channel.changed()
    this.options.event({ type: 'responseWait', phase: 'cleared' })
  }

  // 只显示等待时间，不据此结束本轮。工作机用单调时钟刷新，不跨机比较时间。
  private compaction({ phase, sequence, timeoutSeconds }: CompactionEvent) {
    const { view } = this
    if (
      view.agent !== 'codex' ||
      view.status !== 'busy' ||
      this.cancelling ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1
    )
      return
    if (phase === 'completed') {
      if (sequence === this.compactionSequence) this.endCompaction('completed')
      return
    }
    if (
      phase !== 'started' ||
      view.compaction ||
      sequence <= this.compactionSequence ||
      (timeoutSeconds !== undefined &&
        (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 1800))
    )
      return
    this.compactionSequence = sequence
    this.clearResponseWait()
    // 兼容旧中心明确给出的上限。新版只显示从压缩开始经过的时间。
    const limit = timeoutSeconds === undefined ? {} : { timeoutSeconds }
    view.compaction = { elapsedSeconds: 0, ...limit }
    const started = performance.now()
    const timer = setInterval(() => {
      if (this.compactionTimer !== timer || !view.compaction) return
      const elapsedSeconds = Math.min(
        timeoutSeconds ?? Infinity,
        Math.floor((performance.now() - started) / 1000)
      )
      if (elapsedSeconds === timeoutSeconds) clearInterval(timer)
      if (view.compaction.elapsedSeconds === elapsedSeconds) return
      view.compaction = { elapsedSeconds, ...limit }
      this.channel.changed()
    }, 1000)
    this.compactionTimer = timer
    timer.unref()
    this.channel.changed()
    this.options.event({ type: 'compaction', phase })
  }

  private endCompaction(phase: 'completed' | 'aborted' = 'aborted') {
    if (!this.view.compaction) return
    clearInterval(this.compactionTimer)
    this.compactionTimer = undefined
    delete this.view.compaction
    this.channel.changed()
    this.options.event({ type: 'compaction', phase })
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
      view.status = 'ready'
      this.trace = undefined
      view.model = String(e.model).slice(0, 120)
      this.resolve({
        model: view.model,
        effort: e.effort,
        ...(e.accountChanged === true && { accountChanged: true as const }),
        ...(e.toolsChanged === true && { toolsChanged: true as const }),
        ...(typeof e.thread === 'string' &&
          /^[A-Za-z0-9_-]{1,64}$/.test(e.thread) && { thread: e.thread, resumed: e.resumed === true })
      })
      this.channel.changed()
      return
    }
    if (view.status !== 'busy') {
      if (e.type === 'failure' && view.status === 'starting') return this.fail(e.text)
      this.channel.changed()
      return
    }
    // 这类会话的审批只在本机产生，中心发来的一律拒绝。
    if ((this.work || view.fullAccess) && (e.type === 'approval' || e.type === 'edit')) {
      this.trace?.warn('TOOL_DENIED', { stage: 'approval', toolReason: 'policy', confirmed: false })
      return this.transmit({ kind: 'approve', id: e.id, accept: false })
    }
    if (
      e.type === 'command' ||
      e.type === 'approval' ||
      e.type === 'edit' ||
      (e.type === 'delta' && typeof e.text === 'string' && e.text.trim())
    )
      this.clearResponseWait()
    if (e.type === 'edit') return this.edit(e)
    if (e.type === 'approval') return this.command(e)
    if (e.type === 'agents') return this.options.event(roster(e))
    if (!('text' in e) || typeof e.text !== 'string') {
      // 结算缺少文本时仍要结束本轮。
      if (e.type !== 'complete' && e.type !== 'failure') throw Error()
      e.text = ''
    }
    if (e.type === 'command') {
      const event = commandEvent(e)
      if (!event || !isAbsolute(event.cwd) || !within(view.path, event.cwd)) throw Error()
      recordCommand(this.trace, event)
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
    const reply = (accept: boolean, expired?: boolean, editFailure?: EditFailure) =>
      this.transmit({
        kind: 'approve',
        id: e.id,
        accept,
        ...(expired && { expired: true }),
        ...(editFailure && { editFailure })
      })
    const denied = (err: unknown) => ['EACCES', 'EPERM', 'EROFS'].includes(systemCode(err))
    try {
      // 以本机实时授权为准。查询回执、模型参数和中心的启动模式都不能授予写权限。
      const elevated = this.options.elevated?.() === true
      const edit = prepareEdit(path, e, elevated)
      this.ask(
        {
          kind: 'edit',
          id: randomUUID(),
          cwd: path,
          command: edit.preview,
          reason: '仅此处改动。确认时重新检查路径和原文。'
        },
        (ok, expired) => {
          if (ok) {
            if (elevated && !this.options.elevated?.()) return reply(false)
            try {
              edit.apply()
              this.trace?.step('completed', { tool: 'edit' })
              this.options.event({ type: 'tool', text: '已写入 ' + e.path })
            } catch (err) {
              const reason = denied(err) ? 'permission_denied' : 'conflict'
              this.trace?.warn('TOOL_FAILED', {
                stage: 'tool',
                tool: 'edit',
                toolPhase: 'failed',
                toolReason: reason
              })
              this.options.event({
                type: 'tool',
                text:
                  reason === 'permission_denied'
                    ? '系统拒绝写入，请检查文件和父目录的写权限。'
                    : '目标已更改或无法写入，修改未应用。'
              })
              return reply(false, false, reason)
            }
          }
          reply(ok, expired)
        }
      )
    } catch (err) {
      const reason =
        err instanceof PreviewLimit
          ? 'preview_limit'
          : denied(err)
            ? 'permission_denied'
            : 'invalid_request'
      this.trace?.warn('TOOL_DENIED', {
        stage: 'tool',
        tool: 'edit',
        toolPhase: 'denied',
        toolReason: reason,
        stoppedBy: 'policy'
      })
      this.options.event({
        type: 'tool',
        text:
          err instanceof Error && !('code' in err) && /[\u4e00-\u9fff]/.test(err.message)
            ? err.message
            : '文件不符合修改要求。'
      })
      reply(false, false, reason)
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
      (accept, expired) => {
        if (accept) this.executor?.allowOnce({ id, command, cwd, reason })
        this.transmit({ kind: 'approve', id, accept, ...(expired && { expired: true }) })
      }
    )
  }

  private ask(ask: Ask, answer: (ok: boolean, expired?: boolean) => void) {
    if (this.view.status !== 'busy' || this.cancelling || this.asks.length >= maxAsks)
      return answer(false)
    this.asks.push({ ask, answer })
    if (this.asks.length === 1) this.show()
  }

  // 授权后本轮余下的操作不再询问，包括已经在排队的。
  private show() {
    const [next] = this.asks
    if (!next) return
    if (!this.options.elevated?.()) return this.display(next.ask)
    this.trace?.step('approved', {
      tool: this.trace.data.tool ?? (next.ask.kind === 'edit' ? 'edit' : 'shell'),
      reason: 'approval_granted',
      seq: this.trace.data.toolSeq
    })
    this.asks.shift()
    try {
      next.answer(true)
    } catch {
      /* 连接已断开，由断开事件收尾。 */
    }
    this.show()
  }

  private display(ask: Ask) {
    this.trace?.step('approval', {
      tool: this.trace.data.tool ?? (ask.kind === 'edit' ? 'edit' : 'shell'),
      seq: this.trace.data.toolSeq
    })
    this.view.approval = ask
    // 只在工作机进程内传给绑定的窗口，窗口决定哪些内容可显示在宿主记录中。
    this.options.event({ type: 'approval', ask, root: this.view.path })
    this.approvalTimer = setTimeout(() => {
      try {
        this.approve(ask.id, false, true)
      } catch {
        /* 审批已处理，或连接已断开。 */
      }
    }, approvalTimeoutSeconds * 1000)
    this.channel.changed()
  }

  approve(
    id: string,
    accept: boolean,
    expired = false,
    via: 'chat' | 'panel' | 'control' = 'panel',
    grant?: 'session' | 'project'
  ) {
    const [current] = this.asks
    if (!current || this.view.approval?.id !== id) throw Error('该审批已经失效。')
    const tool = this.trace?.data.tool ?? (current.ask.kind === 'edit' ? 'edit' : 'shell')
    this.trace?.step(expired ? 'timeout' : accept ? 'approved' : 'denied', {
      tool,
      reason: expired ? 'approval_timeout' : 'approval_' + via + (grant ? '_' + grant : ''),
      seq: this.trace.data.toolSeq
    })
    if (!accept)
      this.trace?.warn(expired ? 'APPROVAL_TIMEOUT' : 'APPROVAL_DENIED', {
        stage: 'approval',
        tool,
        toolPhase: expired ? 'timeout' : 'denied',
        toolReason: expired ? 'approval_timeout' : 'rejected',
        stoppedBy: expired ? 'timeout' : 'user',
        confirmed: false
      })
    clearTimeout(this.approvalTimer)
    this.asks.shift()
    this.view.approval = null
    this.options.event({
      type: 'approvalEnd',
      id,
      result: expired ? 'expired' : accept ? 'allowed' : 'denied'
    })
    current.answer(accept === true && expired !== true, expired === true)
    this.show()
    this.channel.changed()
  }

  private finishTurn() {
    this.turn = ''
    this.steering = false
    this.steerId = ''
    this.endCompaction()
    this.clearResponseWait()
    this.waitSequence = 0
    this.compactionSequence = 0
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
      fullAccess: view.fullAccess,
      ...(view.agent === 'codex' && { mode: 'codex' }),
      model: model ?? view.model,
      effort
    })
    this.transmit({
      kind: 'prompt',
      ...(this.trace && { ref: this.trace.ref }),
      text,
      ...(images.length && { images: images.length }),
      ...(context && { context }),
      turn: (this.turn = randomUUID()),
      responseWait: 1,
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

  steer(turn: string, id: string, text: string, images: Image[]) {
    if (
      this.ended ||
      this.cancelling ||
      this.view.status !== 'busy' ||
      this.turn !== turn ||
      !this.steering ||
      this.steerId ||
      !fitsSteer(text, images)
    )
      return false
    this.steerId = id
    try {
      this.transmit({ kind: 'steer', turn, id, text, images })
      return true
    } catch {
      // 没有发出，留在队列中。
      this.steerId = ''
      return false
    }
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
    this.endCompaction()
    this.clearResponseWait()
    this.work?.cancel()
    this.executor?.turn(false)
    clearTimeout(this.approvalTimer)
    this.view.approval = null
    for (const { answer } of this.asks.splice(0)) answer(false)
    this.transmit({ kind: 'cancel' })
  }

  // 会话自行结束，需要告知窗口。
  disconnected() {
    this.endCompaction()
    this.clearResponseWait()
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
    this.endCompaction()
    this.clearResponseWait()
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
