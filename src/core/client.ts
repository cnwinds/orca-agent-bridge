import { randomUUID } from 'node:crypto'
import { within } from './platform.ts'
import { LocalExecutor, type Ask } from './executor.ts'
import { WorkTools } from '../antigravity/work.ts'
import { verifiedAgy } from '../antigravity/catalog.ts'
import { isWorkTool } from '../antigravity/mcp.ts'
import { record, safeModel, safeId } from './center.ts'
import type { UpdateClient } from '../update/channel.ts'
import type { Link } from './transport.ts'
import { provider, denied, extraAgent } from './access.ts'
import type { State, Message, ExtraAgent } from '../protocol.ts'
import type { CodexEvent } from './api.ts'
import type { NativeEvent } from '../native/types.ts'
import { initialState } from '../protocol.ts'
import { isAbsolute } from 'node:path'
import { cleanCatalog, type ModelCatalog } from './models.ts'
import { commandEvent } from './commands.ts'
import { prepareEdit } from './edit.ts'

export class Conversation {
  private sid = ''
  private executor?: LocalExecutor
  private work?: WorkTools
  private turn = ''
  private hasAgy = false
  private timer?: NodeJS.Timeout
  private decision?: (ok: boolean) => void
  private approvalTimer?: NodeJS.Timeout
  private activeText?: Message
  private link: Link
  private state: State
  private signal: () => void
  private binary: string
  private controls = false
  private featuresReady?: () => void
  private updates?: UpdateClient
  private usingControls = false
  private probe?: { id: string; finish: (data?: unknown, packet?: Record<string, unknown>) => void }
  private native?: (event: NativeEvent | { type: 'ready'; model: string; effort?: string }) => void
  private stopped = false
  private cancelling = false

  constructor(
    link: Link,
    state: State,
    binary: string,
    signal: () => void,
    native?: Conversation['native'],
    updates?: UpdateClient
  ) {
    delete state.client.agents
    delete state.client.catalog
    this.updates = updates
    this.native = native
    this.link = link
    this.state = state
    this.binary = binary
    this.signal = signal
    link.onMessage((packet) => this.receive(packet))
  }
  private checkAccess(agy: boolean, agent?: ExtraAgent) {
    const offered = this.state.client.agents
    if (!offered) throw Error('中心尚未返回设备权限，请检查连接并将中心升级到 0.8.1。')
    if (agent !== undefined && (!extraAgent(agent) || agy)) throw Error(denied)
    if (!offered.includes(agent ?? (agy ? 'antigravity' : 'codex')) || (agy && !this.hasAgy))
      throw Error(denied)
  }
  async nativeProviders() {
    // 重连后自动接入可能先于权限公告。超时也不能以旧协议绕过授权。
    if (!this.controls && !this.stopped) {
      if (this.featuresReady) throw Error('正在等中心返回模型支持信息。')
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          this.featuresReady = undefined
          resolve()
        }
        const timer = setTimeout(finish, 1500)
        this.featuresReady = finish
      })
    }
    if (this.stopped || !this.controls || !this.state.client.agents)
      throw Error('请先连接中心并等待设备授权。')
    return [...this.state.client.agents]
  }
  async nativeModels(agy = false, agent?: ExtraAgent): Promise<ModelCatalog> {
    if (!this.controls) await this.nativeProviders()
    this.checkAccess(agy, agent)
    if (this.stopped || this.sid || this.probe) throw Error('请先结束现有会话。')
    return new Promise((resolve, reject) => {
      const id = randomUUID()
      const finish = (data?: unknown, packet?: Record<string, unknown>) => {
        if (this.probe?.id !== id) return
        this.probe = undefined
        clearTimeout(timer)
        if (packet?.agent !== agent || (packet?.error && !agy)) {
          reject(
            Error(
              typeof packet?.error === 'string'
                ? packet.error.slice(0, 260)
                : '获取中心模型失败，请核对智能体和设备授权。'
            )
          )
          return
        }
        if (agy && (packet?.agy !== true || packet.version !== verifiedAgy || packet.error)) {
          reject(
            Error(
              typeof packet?.error === 'string'
                ? packet.error.slice(0, 260)
                : '中心未能提供 Antigravity 模型，请检查版本和登录。'
            )
          )
          return
        }
        if (!agy && packet?.agy === true) {
          reject(Error('中心返回了错误的模型来源。'))
          return
        }
        try {
          this.checkAccess(agy, agent)
          resolve(cleanCatalog(data))
        } catch {
          reject(Error('读取中心模型失败，请检查中心登录和连接后重新授权。'))
        }
      }
      const timer = setTimeout(() => finish(), agent ? 35000 : agy ? 22000 : 10500)
      this.probe = { id, finish }
      try {
        this.link.send({
          kind: 'nativeModels',
          sid: id,
          ...(agent ? { agent } : {}),
          ...(agy ? { agy: true } : {})
        })
      } catch {
        finish()
      }
    })
  }
  private transmit(data: Record<string, unknown>) {
    if (!this.sid || this.stopped) throw Error('当前会话已结束。')
    this.link.send({ ...data, sid: this.sid })
  }
  private receive(packet: unknown) {
    if (!record(packet) || this.stopped) return
    if (packet.kind === 'nativeFeatures' && packet.version === 1) {
      if (!this.controls || packet.policyOnly !== true) {
        this.controls = true
        delete this.state.client.catalog
        this.hasAgy = packet.agy === true
        if (Array.isArray(packet.agents)) {
          this.state.client.agents = [...new Set(packet.agents.filter(provider))].filter(
            (id) => id !== 'antigravity' || this.hasAgy
          )
        } else delete this.state.client.agents
        this.signal()
        this.featuresReady?.()
      }
      this.updates?.offer(
        packet.autoUpdate === false ? packet.managedRelease : packet.release,
        packet.deviceUpdates === 1,
        packet.autoUpdate
      )
      return
    }
    if (packet.kind === 'requestUpdate') {
      if (safeId(packet.sid)) this.updates?.request(packet.current, packet.target, packet.sid)
      return
    }
    if (packet.kind === 'releasePart') return this.updates?.receive(packet)
    if (packet.kind === 'nativeModels' && this.probe && packet.sid === this.probe.id)
      return this.probe.finish(packet.catalog, packet)
    if (!this.sid || packet.sid !== this.sid) return
    try {
      if (packet.kind === 'agyTool') {
        const { turn, id, tool, args, sid } = packet
        const work = this.work
        if (
          !work ||
          !this.turn ||
          this.turn !== turn ||
          this.cancelling ||
          this.state.chat.status !== 'busy' ||
          !safeId(id) ||
          !isWorkTool(tool)
        )
          return
        const reply = (output: string, error: boolean) => {
          if (this.work !== work || this.sid !== sid || turn !== this.turn || this.cancelling) return
          try {
            this.transmit({ kind: 'agyResult', turn, id, output, error })
          } catch {
            this.stop('工具响应发送失败。')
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
        return
      }
      if (packet.kind === 'exec') {
        if (this.work) throw Error()
        this.executor?.receive(packet.request)
        return
      }
      if (packet.kind !== 'event' || !record(packet.event)) throw Error()
      const e = packet.event as CodexEvent
      const chat = this.state.chat
      if (e.type === 'closed') {
        this.stop(String(e.text).slice(0, 500))
        return
      }
      if (e.type === 'ready' && chat.status === 'starting') {
        if ((e.fullAccess === true) !== chat.fullAccess) {
          this.stop('中心未确认所选访问权限，请将两端升级到同一版本。')
          return
        }
        clearTimeout(this.timer)
        chat.status = 'ready'
        chat.model = String(e.model).slice(0, 120)
        this.native?.({ type: 'ready', model: chat.model, effort: e.effort })
      } else if (chat.status === 'busy') {
        if ((this.work || chat.fullAccess) && (e.type === 'approval' || e.type === 'edit')) {
          this.stop('权限协议不一致，已停止完全访问。')
          return
        }
        if (e.type === 'edit') {
          const reply = (accept: boolean) => this.transmit({ kind: 'approve', id: e.id, accept })
          try {
            const edit = prepareEdit(chat.path, e)
            this.ask(
              {
                kind: 'edit',
                id: randomUUID(),
                cwd: chat.path,
                command: edit.preview,
                reason: '仅此处改动。确认时重新检查路径和原文。'
              },
              (ok) => {
                if (ok) {
                  try {
                    edit.apply()
                    chat.messages.push({ role: 'info', text: '已写入 ' + e.path })
                  } catch {
                    chat.messages.push({ role: 'info', text: '目标已更改或无法写入，修改未应用。' })
                    ok = false
                  }
                }
                reply(ok)
              }
            )
          } catch (err) {
            chat.messages.push({
              role: 'info',
              text:
                err instanceof Error && /[\u4e00-\u9fff]/.test(err.message)
                  ? err.message
                  : '文件不符合修改要求。'
            })
            reply(false)
            this.changed()
          }
          return
        }
        if (e.type === 'approval') {
          const { id, command, cwd, reason } = e
          if (
            typeof id !== 'string' ||
            typeof command !== 'string' ||
            typeof cwd !== 'string' ||
            !isAbsolute(cwd) ||
            !within(chat.path, cwd) ||
            command.length > 6000 ||
            !command.trim() ||
            /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(command + cwd)
          ) {
            this.transmit({ kind: 'approve', id, accept: false })
            return
          }
          this.ask(
            { id: randomUUID(), cwd, command, reason: String(reason || '').slice(0, 512) },
            (accept) => {
              if (accept) this.executor?.allowOnce({ id, command, cwd, reason })
              this.transmit({ kind: 'approve', id, accept })
            }
          )
          return
        }
        if (!('text' in e) || typeof e.text !== 'string') throw Error()
        if (e.type === 'command' && this.usingControls) {
          const event = commandEvent(e)
          if (!event || !isAbsolute(event.cwd) || !within(chat.path, event.cwd)) throw Error()
          this.native?.(event)
          return
        }
        if (e.type === 'delta' || e.type === 'complete' || e.type === 'failure' || e.type === 'tool')
          this.native?.(e)
        if (e.type === 'delta' || e.type === 'complete') {
          if (!this.activeText && e.text) {
            this.activeText = { role: 'assistant', text: '' }
            chat.messages.push(this.activeText)
          }
          if (this.activeText && e.text)
            this.activeText.text = (
              e.type === 'complete' ? e.text : this.activeText.text + e.text
            ).slice(-20000)
        }
        if (e.type === 'tool') chat.messages.push({ role: 'tool', text: e.text.slice(0, 2600) })
        if (e.type === 'complete' || e.type === 'failure') {
          if (e.type === 'failure') chat.messages.push({ role: 'info', text: e.text.slice(0, 1000) })
          this.finishTurn()
        }
      } else if (e.type === 'failure') {
        this.stop(e.text)
        return
      }
      this.changed()
    } catch {
      this.stop('收到无法核对的会话信息，已安全断开。')
    }
  }
  private ask(a: Ask, answer: (ok: boolean) => void) {
    const c = this.state.chat
    if (
      c.status !== 'busy' ||
      this.cancelling ||
      this.decision ||
      this.state.workspace?.path !== c.path
    ) {
      answer(false)
      return
    }
    c.approval = a
    this.native?.({ type: 'tool', text: '等待工作机确认，请打开「个人设备桥」侧栏核对并批准或拒绝。' })
    this.decision = answer
    this.approvalTimer = setTimeout(() => {
      try {
        this.approve(a.id, false)
      } catch {
        this.stop('审批过期。')
      }
    }, 90000)
    this.changed()
  }
  approve(id: string, accept: boolean) {
    const c = this.state.chat
    if (c.approval?.id !== id || !this.decision) throw Error('该审批已经失效。')
    if (accept && this.state.workspace?.path !== c.path) throw Error('请切回本次会话的工作区。')
    clearTimeout(this.approvalTimer)
    const answer = this.decision
    this.decision = undefined
    c.approval = null
    answer(accept === true)
    this.changed()
  }
  private finishTurn() {
    this.turn = ''
    this.work?.cancel()
    this.cancelling = false
    this.executor?.turn(false)
    clearTimeout(this.approvalTimer)
    this.decision = undefined
    this.activeText = undefined
    this.state.chat.status = 'ready'
    this.state.chat.approval = null
  }
  private changed() {
    const a = this.state.chat.messages
    // 对话只保留在内存，限制面板消息大小，给审批及配对状态留出余量。
    while (a.length > 32 || (a.length > 1 && Buffer.byteLength(JSON.stringify(a)) > 130000)) a.shift()
    this.signal()
  }
  start(
    workspace: string,
    model: string,
    fullAccess = false,
    nativeControls = false,
    agy = false,
    agent?: ExtraAgent
  ) {
    if (this.sid || this.stopped) throw Error('请先结束现有会话。')
    if (!safeModel(model)) throw Error('请输入有效的模型名，或留空使用中心默认模型。')
    this.checkAccess(agy, agent)
    this.usingControls = nativeControls && this.controls
    const sid = (this.sid = randomUUID())
    this.state.chat = {
      ...initialState().chat,
      status: 'starting',
      path: workspace,
      model,
      fullAccess,
      ...(agent ? { agent } : {})
    }
    try {
      const active = () =>
        this.sid === sid &&
        !this.cancelling &&
        this.state.workspace?.path === workspace &&
        this.state.chat.status === 'busy' &&
        this.state.chat.fullAccess === fullAccess
      if (agy || agent) {
        if ((agy && !this.hasAgy) || !this.usingControls) throw Error()
        this.work = new WorkTools({
          binary: this.binary,
          workspace,
          fullAccess,
          active,
          request: (a, answer) => (active() ? this.ask(a, answer) : answer(false)),
          event: (e) => {
            if (!active()) return
            if (this.state.native.status === 'active') this.native?.(e)
            else {
              this.state.chat.messages.push({ role: 'tool', text: e.text.slice(0, 2600) })
              this.changed()
            }
          }
        })
      } else
        this.executor = new LocalExecutor({
          binary: this.binary,
          workspace,
          fullAccess,
          active,
          trace: (text) => {
            if (this.sid === sid) {
              if (!this.usingControls || !text.startsWith('执行命令 · '))
                this.native?.({ type: 'tool', text })
              this.state.chat.messages.push({ role: 'tool', text })
              this.changed()
            }
          },
          publish: (data) => {
            if (this.sid === sid) this.transmit({ kind: 'result', data })
          },
          request: (a, answer) => (this.sid === sid ? this.ask(a, answer) : answer(false)),
          failed: (why) => {
            if (this.sid === sid) this.stop(why)
          }
        })
      this.timer = setTimeout(() => {
        if (this.sid === sid) this.stop('等待中心启动超时。')
      }, 50000)
      this.transmit({
        kind: 'start',
        ...(agent ? { agent } : {}),
        workspace,
        model,
        fullAccess,
        ...(this.usingControls ? { nativeControls: true } : {}),
        ...(agy ? { agy: true } : {})
      })
    } catch {
      this.stop('无法启动本机执行器或连接中心。')
    }
    this.changed()
  }
  send(text: string, effort?: string, model?: string) {
    const c = this.state.chat
    if (c.status !== 'ready' || !this.sid || this.state.workspace?.path !== c.path)
      throw Error('会话未就绪或工作区已切换。')
    if (!text.trim() || text.length > 24000) throw Error('消息长度需为 1 到 24000 字符。')
    this.transmit({
      kind: 'prompt',
      text,
      ...(this.work ? { turn: (this.turn = randomUUID()) } : {}),
      ...(this.usingControls && effort ? { effort } : {}),
      ...(this.usingControls && model ? { model } : {})
    })
    if (this.usingControls && model) c.model = model
    c.status = 'busy'
    this.executor?.turn(true)
    c.messages.push({ role: 'user', text })
    this.changed()
  }
  cancel() {
    if (this.state.chat.status !== 'busy' || this.cancelling) return
    this.cancelling = true
    this.work?.cancel()
    this.executor?.turn(false)
    const a = this.state.chat.approval
    if (a) this.approve(a.id, false)
    this.transmit({ kind: 'cancel' })
  }
  stop(reason = '') {
    this.cancelling = false
    clearTimeout(this.timer)
    clearTimeout(this.approvalTimer)
    this.decision = undefined
    this.activeText = undefined
    if (this.sid && !this.stopped) {
      try {
        this.transmit({ kind: 'stop' })
      } catch {}
    }
    const previous = this.sid
    this.sid = ''
    this.turn = ''
    this.work?.close()
    this.work = undefined
    this.executor?.close()
    this.executor = undefined
    this.state.chat = initialState().chat
    if (reason) this.state.error = reason
    if (previous) this.native?.({ type: 'closed', text: reason })
    this.changed()
  }
  dispose() {
    this.stopped = true
    this.featuresReady?.()
    this.probe?.finish()
    this.stop()
  }
}
