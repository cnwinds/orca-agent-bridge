import type { NativeEvent, NativeWindow, Opened, WindowAccess } from '../native/types.ts'
import type { Provider, State } from '../protocol.ts'
import type { CenterClient } from './client.ts'
import type { Conversation } from './conversation.ts'
import type { Extra } from './input.ts'
import { usableRoot } from './platform.ts'
import { isRelay } from './models.ts'

export type Workspace = NonNullable<State['workspace']>
export const accessChanged = '执行权限已切换，请重新发送这条消息。'
const stale = '授权已变化，请核对后重试。'

type Host = {
  client: CenterClient
  // 本机 Orca 中的全部项目。
  projects: () => Promise<Workspace[]>
  offers: (agent: Provider, model: string) => boolean
  label: (agent: Provider, model: string) => string | undefined
  fullAccess: (project: Workspace) => boolean
  // 保存或收回项目的长期授权。current 在保存前后核对，不再成立时不留下授权。
  trust?: (project: Workspace, enabled: boolean, current: () => boolean) => Promise<void>
  title?: () => string
  changed?: () => void
  // 等正在进行的目录读取结束。
  settled: () => Promise<void>
  installing: () => boolean
  draining?: () => boolean
  started: () => void
  // 会话数量减少。
  released: () => void
}
type Slot = {
  emit: (event: NativeEvent) => void
  project?: Workspace
  conversation?: Conversation
  sending: boolean
  granted?: boolean
  revision: number
  // 发送前的核对或传图期间，用户已经点了停止。
  cancelled?: boolean
}

// 每个 Pi Chat 窗口一个会话，按窗口启动时的目录绑定项目，切换侧栏项目不影响它们。
export class Sessions {
  private readonly host: Host
  private readonly slots = new Set<Slot>()

  constructor(host: Host) {
    this.host = host
  }
  get size() {
    return this.slots.size
  }

  window(cwd: string, emit: Slot['emit']): NativeWindow {
    let slot: Slot | undefined
    const { client } = this.host
    return {
      get extended() {
        return client.chat
      },
      open: async (model, agent, thread) => {
        this.checkAdmission()
        if (!this.host.offers(agent, model)) throw Error('中心未授权使用该模型。')
        // 同一窗口换用另一个服务时结束原来的会话。
        this.end(slot)
        slot = undefined
        const next: Slot = (slot = { emit, sending: false, revision: 0 })
        this.slots.add(next)
        return this.start(next, cwd, model, agent, thread)
      },
      access: () => this.info(slot),
      reopen: async (model, thread) => {
        this.checkAdmission()
        const s = slot
        const view = s?.conversation?.view
        if (
          !s?.conversation ||
          !view ||
          !this.slots.has(s) ||
          view.status !== 'ready' ||
          s.sending ||
          isRelay(model) ||
          isRelay(view.model)
        )
          throw Error(accessChanged)
        // 复用同一个窗口的授权。重新启动前后都核对项目，旧窗口不能把授权带去另一个目录。
        s.sending = true
        return this.start(s, cwd, model, view.agent, thread)
      },
      decide: (id, accept, grant, scope) => this.answer(slot, id, accept, grant, 'chat', scope),
      sessionAccess: (expected, enabled, current) => this.change(slot, expected, enabled, current),
      projectAccess: (expected, enabled, current) =>
        this.changeProject(slot, expected, enabled, current),
      send: (text, effort, model, extra) => this.send(slot, text, effort, model, extra),
      steer: async (turn, id, text, images) => {
        const current = slot
        if (!current?.project || !current.conversation) return false
        const { project, conversation } = current
        await this.verify(current, project)
        const { agent, model } = conversation.view
        if (
          current !== slot ||
          current.cancelled ||
          !this.host.offers(agent, model) ||
          (conversation.unrestricted && !this.canRun(current))
        )
          return false
        return conversation.steer(turn, id, text, images)
      },
      cancel: () => {
        if (slot?.sending) slot.cancelled = true
        slot?.conversation?.cancel()
      },
      stop: () => this.end(slot)
    }
  }

  private async start(
    slot: Slot,
    cwd: string,
    model: string,
    agent: Provider,
    thread?: string
  ): Promise<Opened> {
    const { client, offers, label, fullAccess, settled, started } = this.host
    let replaced = !slot.conversation
    try {
      if (!client.concurrent) await settled()
      const project = await this.locate(cwd)
      this.check(slot)
      if (slot.project && (slot.project.id !== project.id || slot.project.path !== project.path))
        throw Error(accessChanged)
      if (!offers(agent, model)) throw Error('中心已不再提供该模型，请重新选择。')
      slot.project = project
      // 一直保留原会话供撤权，直到核对完成且能同步替换执行器。
      replaced = true
      slot.conversation?.stop()
      started()
      slot.conversation = client.open({
        project,
        model,
        label: label(agent, model),
        agent,
        fullAccess: !isRelay(model) && (slot.granted === true || fullAccess(project)),
        thread,
        event: slot.emit,
        elevated: () => this.canRun(slot),
        ended: (reason) => this.lost(slot, reason)
      })
      return await slot.conversation.ready
    } catch (e) {
      // 还没有替换时，原会话继续可用。
      if (replaced) this.end(slot)
      throw e
    } finally {
      slot.sending = false
    }
  }

  private async send(
    slot: Slot | undefined,
    text: string,
    effort?: string,
    model?: string,
    extra?: Extra
  ) {
    this.checkAdmission()
    const { conversation, project } = slot ?? {}
    if (!slot || !conversation || !project || !this.slots.has(slot))
      throw Error('会话已结束，请重新发送。')
    // 核对项目期间状态仍是空闲，此时不能把会话让给新窗口。
    slot.sending = true
    slot.cancelled = false
    try {
      const { agent } = conversation.view
      await this.verify(slot, project)
      if (model && !this.host.offers(agent, model)) throw Error('中心已不再提供该模型，请重新选择。')
      // 授权失效后不能沿用已经放开限制的执行器。
      if (
        (model && isRelay(model) !== isRelay(conversation.view.model)) ||
        (conversation.unrestricted && !this.canRun(slot))
      ) {
        this.lost(slot, accessChanged)
        throw Error(accessChanged)
      }
      if (extra?.images?.length && !slot.cancelled) await conversation.attach(extra.images)
      if (slot.cancelled) throw Error('已取消发送。')
      conversation.send(text, effort, model, model && this.host.label(agent, model), extra)
    } finally {
      slot.sending = false
    }
  }

  private canRun(slot: Slot) {
    return (
      !!slot.project &&
      !!slot.conversation &&
      this.slots.has(slot) &&
      !isRelay(slot.conversation.view.model) &&
      (slot.granted === true || this.host.fullAccess(slot.project))
    )
  }
  private info(slot?: Slot): WindowAccess | undefined {
    if (!slot?.conversation || !slot.project || !this.slots.has(slot)) return
    const { id, model, project, fullAccess } = slot.conversation.view
    const scope = isRelay(model)
      ? 'relay'
      : this.host.fullAccess(slot.project)
        ? 'project'
        : slot.granted
          ? 'session'
          : 'ask'
    return {
      id,
      agent: slot.conversation.view.agent,
      project,
      scope,
      fullAccess,
      revision: slot.revision,
      center: this.host.title?.() ?? '中心'
    }
  }
  private find(id: string) {
    return [...this.slots].find((s) => s.conversation?.view.id === id)
  }
  access(id: string) {
    return this.info(this.find(id))
  }
  private unchanged(slot: Slot, expected: WindowAccess) {
    const current = this.info(slot)
    return (
      current?.id === expected.id &&
      current.scope === expected.scope &&
      current.revision === expected.revision &&
      current.scope !== 'relay'
    )
  }
  private checkAccess(slot: Slot, expected: WindowAccess) {
    if (!this.unchanged(slot, expected) || expected.scope === 'project') throw Error(stale)
  }
  private async change(
    slot: Slot | undefined,
    expected: WindowAccess,
    enabled: boolean,
    current = () => true
  ) {
    if (!slot?.project || !slot.conversation) throw Error('会话已结束。')
    this.checkAccess(slot, expected)
    if (enabled) {
      await this.verify(slot, slot.project)
      this.checkAccess(slot, expected)
      const { agent, model } = slot.conversation.view
      if (!current() || !this.host.offers(agent, model)) throw Error(accessChanged)
    }
    slot.revision++
    slot.granted = enabled
    if (!enabled && slot.conversation.unrestricted) this.lost(slot, accessChanged)
    else this.host.changed?.()
  }
  private async changeProject(
    slot: Slot | undefined,
    expected: WindowAccess,
    enabled: boolean,
    current: () => boolean
  ) {
    const { project, conversation } = slot ?? {}
    if (!slot || !project || !conversation || !this.host.trust) throw Error('会话已结束。')
    const { agent, model } = conversation.view
    const valid = () =>
      current() && this.unchanged(slot, expected) && (!enabled || this.host.offers(agent, model))
    if (enabled) await this.verify(slot, project)
    if ((expected.scope === 'project') === enabled || !valid()) throw Error(stale)
    await this.host.trust(project, enabled, valid)
  }
  async setAccess(id: string, enabled: boolean) {
    const expected = this.access(id)
    if (!expected) throw Error('会话已结束。')
    await this.change(this.find(id), expected, enabled)
  }
  private async answer(
    slot: Slot | undefined,
    id: string,
    accept: boolean,
    grant?: WindowAccess,
    via: 'chat' | 'control' | 'panel' = 'chat',
    scope: 'session' | 'project' = 'session'
  ) {
    const conversation = slot?.conversation
    const pending = () => conversation === slot?.conversation && conversation?.view.approval?.id === id
    if (!slot?.project || !conversation || !pending()) throw Error('该审批已经失效。')
    if (grant && (!accept || grant.scope !== 'ask')) throw Error(stale)
    // 同项目的另一个窗口已经授权时，只需批准这一项。
    if (this.canRun(slot)) grant = undefined
    if (grant && scope === 'project') await this.changeProject(slot, grant, true, pending)
    else if (accept) await this.verify(slot, slot.project)
    if (!pending()) throw Error('该审批已经失效。')
    if (grant && scope === 'session') {
      this.checkAccess(slot, grant)
      const { agent, model } = conversation.view
      if (!this.host.offers(agent, model)) throw Error(accessChanged)
      slot.granted = true
      slot.revision++
    }
    conversation.approve(id, accept, false, via, grant && scope)
  }
  async approve(id: string, accept: boolean, scope?: 'session', via: 'control' | 'panel' = 'panel') {
    const slot = [...this.slots].find((s) => s.conversation?.view.approval?.id === id)
    if (scope !== undefined && scope !== 'session') throw Error('授权范围无效。')
    await this.answer(slot, id, accept, scope ? this.info(slot) : undefined, via)
  }
  cancel(id: string) {
    for (const { conversation } of this.slots) if (conversation?.view.id === id) conversation.cancel()
  }
  projectAccess(project: Workspace, enabled: boolean) {
    for (const slot of [...this.slots]) {
      if (slot.project?.id !== project.id || slot.project.path !== project.path) continue
      if (slot.conversation && isRelay(slot.conversation.view.model)) continue
      slot.revision++
      slot.granted = false
      if (!enabled && slot.conversation?.unrestricted) this.lost(slot, accessChanged)
    }
  }
  close() {
    for (const slot of [...this.slots]) this.end(slot)
  }
  get working() {
    return [...this.slots].some((s) => s.sending || s.conversation?.view.status !== 'ready')
  }
  // 结束全部会话，窗口保留，下一条消息重新接入。
  reset(reason: string) {
    for (const slot of [...this.slots]) this.lost(slot, reason)
  }

  // 只拒绝新会话和新轮次。已提交的任务仍需在审批时复查项目。
  private checkAdmission() {
    if (this.host.draining?.()) throw Error('本机正准备升级，暂不接收新请求。请在升级完成后重新发送。')
  }
  private check(slot: Slot) {
    if (!this.slots.has(slot)) throw Error('Pi Chat 已断开。')
    if (this.host.installing()) throw Error('更新安装中，请等待插件重载。')
  }
  private async projects() {
    try {
      return await this.host.projects()
    } catch {
      throw Error('暂时无法核对 Orca 中的项目，请稍后重试。')
    }
  }
  private async locate(cwd: string): Promise<Workspace> {
    const path = usableRoot(cwd)
    for (const project of await this.projects()) {
      if (rootOf(project.path) === path) return { ...project, path }
    }
    throw Error('Pi Chat 所在的目录不是本机 Orca 中的项目，请在项目中新建会话。')
  }
  // 项目被移除或目录改指别处后，不能继续在旧目录执行。
  private async verify(slot: Slot, { id, path }: Workspace) {
    const project = (await this.projects()).find((p) => p.id === id)
    this.check(slot)
    if (!project || rootOf(project.path) !== path)
      throw Error('项目已从 Orca 移除或目录已变化，本次没有执行。请重新打开原项目，或新建 Pi Chat。')
  }

  // 会话不是由窗口结束的。窗口仍可使用，再次发送会启动新会话。
  private lost(slot: Slot, reason: string) {
    if (!this.slots.has(slot)) return
    this.end(slot)
    slot.emit({
      type: 'lost',
      text: reason,
      ...(reason === accessChanged && { revoked: true as const })
    })
  }
  private end(slot?: Slot) {
    // 先移除，使停止过程中触发的回调失效。
    if (!slot || !this.slots.delete(slot)) return
    slot.conversation?.stop()
    this.host.released()
  }
}

function rootOf(path: string) {
  try {
    return usableRoot(path)
  } catch {
    return ''
  }
}
