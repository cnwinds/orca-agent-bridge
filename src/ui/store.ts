import { atom, plugin, read, set, type PanelContext } from 'orca'
import type { Action, CliId, DeviceLimit, Provider, State, UsageSettings } from '../protocol'

export type Page = 'work' | 'center' | 'runtimes'
// 中心页逐级进入，每一层只处理一件事。
export type View =
  | { at: 'home' }
  | { at: 'settings' }
  | { at: 'device'; id: string }
  | { at: 'newGroup' }
  | { at: 'group'; id: string }
  | { at: 'access'; id: string; agent: Provider; group?: boolean }
export type Mode = 'off' | 'all' | 'selected'
export type AccessDraft = { mode: Mode; selected: string[]; query: string; page: number }
export type LimitDraft = { limit: DeviceLimit; daily: string }
export type UsageDraft = { settings: UsageSettings; hourly: string }
export const poolAgents = ['codex', 'cursor', 'pi'] as const
export type PoolAgent = (typeof poolAgents)[number]
export type ClientState = State['client']

export const current = atom<State | null>(null)
export const failure = atom('')
const waiting = atom<boolean | Provider>(false)
const revoking = atom(false)

export const page = atom<Page>('work')
export const view = atom<View>({ at: 'home' })
export const openedHelp = atom('')
export const runtimeDetail = atom<CliId | null>(null)
// 正在二次确认的操作。同一时刻只有一项。
export const confirm = atom('')
// 确认键按会话或审批编号区分，避免多张卡片共用同一项确认。
export const sessionAccessKey = (id: string) => 'session/' + id
export const approvalAccessKey = (id: string) => 'approval-session/' + id

// 邀请和草稿只存在当前面板内，均不写入插件或工作区偏好。
export const invitation = atom('')
export const deviceName = atom<string | null>(null)
export const myName = atom<string | null>(null)
export const address = atom('')
export const listenDraft = atom('')
export const inviteDraft = atom('')
export const port = atom<string | null>(null)
export const resume = atom<boolean | null>(null)
export const listening = atom(false)
export const revealed = atom('')
export const access = atom<AccessDraft | null>(null)
export const groupName = atom<string | null>(null)
export const groupSource = atom('')
export const membership = atom<{ id: string; groupId: string | null } | null>(null)
export const pairingGroups = atom<{ id: string; code: string; groupId: string }[]>([])
export const limit = atom<LimitDraft | null>(null)
export const usageExpanded = atom(false)
export const usage = atom<UsageDraft | null>(null)
// ids 为空表示还没有改动，继续跟随已保存的选择。
export const pool = atom<{ agent: PoolAgent; ids: string[] | null } | null>(null)
// 备注名、继续添加和更多区的面板内草稿。
export const aliasDraft = atom<{ kind: 'center' | 'device'; id: string; value: string } | null>(null)
export const addingCenter = atom(false)
export const workMore = atom(false)
// 中心侧工作机的二次分享授权草稿。
export const relays = atom<{ id: string; models: string[]; query: string; page: number } | null>(null)

export const busy = () => !!read(waiting)
export const readingModels = (agent: Provider) => read(waiting) === agent
// 撤回权限不等待其他请求，只防止重复提交。
export const locked = () => busy() || read(revoking)
export const installing = (s: State) => s.updates.status === 'installing'
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export function poolOf(s: State, agent: PoolAgent) {
  return agent === 'codex' ? s.host.codexPool : s.host.profilePools[agent]
}
// 只有一个登录时没有可分配的内容。
export function pooled(s: State) {
  return poolAgents.filter((id) => (poolOf(s, id).accounts?.length ?? 0) > 1)
}

// 旧状态没有 centers 时把选中的中心当作唯一一项，保留单中心流程。
export function centersOf(s: State): ClientState[] {
  if (s.centers?.length) return s.centers
  return s.client.saved || s.client.id || s.client.status !== 'idle' || !!s.client.host ? [s.client] : []
}

export function selectedCenterId(s: State) {
  return s.client.id
}

function draftAccess(s: State, { id, agent, group }: Extract<View, { at: 'access' }>) {
  const owners = group ? s.host.groups : s.host.devices
  const rule = owners.find((d) => d.id === id)?.access[agent]
  set(access, {
    mode: rule === '*' ? 'all' : rule?.length ? 'selected' : 'off',
    selected: Array.isArray(rule) ? rule : [],
    query: '',
    page: 0
  })
}

export function go(next: View) {
  set(openedHelp, '')
  set(runtimeDetail, null)
  set(view, next)
  set(confirm, '')
  set(revealed, '')
  set(inviteDraft, '')
  set(listenDraft, '')
  set(limit, null)
  set(usageExpanded, false)
  set(usage, null)
  set(pool, null)
  set(aliasDraft, null)
  set(relays, null)
  set(groupName, null)
  set(groupSource, '')
  set(membership, null)
  set(myName, null)
  const s = read(current)
  if (next.at === 'access' && s) draftAccess(s, next)
  else set(access, null)
}

export function open(next: Page) {
  const keepAccess =
    read(view).at === 'access' &&
    (next === 'runtimes' || (read(page) === 'runtimes' && next === 'center'))
  set(page, next)
  if (keepAccess) {
    set(openedHelp, '')
    set(confirm, '')
    set(runtimeDetail, null)
  } else go({ at: 'home' })
  if (next === 'center') return discover()
}

// 从授权页排查本机程序时保留选择草稿，设备或权限变化仍由 reconcile 处理。
export function inspectRuntime(id: CliId) {
  set(openedHelp, '')
  set(confirm, '')
  set(revealed, '')
  set(runtimeDetail, id)
  set(page, 'runtimes')
}

// 设置被其他操作改变后，不能继续显示或提交依据旧值填写的草稿。
function reconcile(old: State | null, s: State) {
  const at = read(view)
  if (at.at === 'group' || (at.at === 'access' && at.group)) {
    const group = s.host.groups.find((g) => g.id === at.id)
    const before = old?.host.groups.find((g) => g.id === at.id)
    if (!group) go({ at: 'home' })
    else {
      if (group.name !== before?.name) set(groupName, null)
      if (at.at === 'access' && !same(before?.access[at.agent], group.access[at.agent]))
        draftAccess(s, at)
    }
  } else if (at.at === 'device' || at.at === 'access') {
    const device = s.host.devices.find((d) => d.id === at.id)
    const before = old?.host.devices.find((d) => d.id === at.id)
    if (!device) go({ at: 'home' })
    else {
      if (at.at === 'access' && device.groupId) go({ at: 'device', id: device.id })
      else if (at.at === 'access' && !same(before?.access[at.agent], device.access[at.agent]))
        draftAccess(s, at)
      if (!same(before?.usage?.limit, device.usage?.limit)) set(limit, null)
      if (!device.usage || s.host.usage.settings.mode === 'off') set(usageExpanded, false)
    }
  }
  const move = read(membership)
  if (move) {
    const device = s.host.devices.find((d) => d.id === move.id)
    const before = old?.host.devices.find((d) => d.id === move.id)
    if (
      !device ||
      before?.groupId !== device.groupId ||
      (move.groupId && !s.host.groups.some((g) => g.id === move.groupId))
    )
      set(membership, null)
  }
  const source = read(groupSource)
  if (source && !s.host.devices.some((d) => d.id === source && !d.groupId)) set(groupSource, '')
  const choices = read(pairingGroups)
  const valid = choices.filter(
    (c) =>
      s.host.pending.some((p) => p.id === c.id && p.code === c.code) &&
      s.host.groups.some((g) => g.id === c.groupId)
  )
  if (valid.length !== choices.length) set(pairingGroups, valid)
  const relayDraft = read(relays)
  if (relayDraft) {
    const owner = (state: State | null) =>
      (at.at === 'group' ? state?.host.groups : state?.host.devices)?.find((d) => d.id === relayDraft.id)
    const target = owner(s)
    if (!target || ('groupId' in target && target.groupId) || !same(owner(old)?.relays, target.relays))
      set(relays, null)
  }
  const alias = read(aliasDraft)
  if (alias?.kind === 'device') {
    const device = s.host.devices.find((d) => d.id === alias.id)
    const before = old?.host.devices.find((d) => d.id === alias.id)
    if (!device || !same(before?.alias, device.alias)) set(aliasDraft, null)
  } else if (alias?.kind === 'center') {
    const center = centersOf(s).find((c) => c.id === alias.id)
    const before = old && centersOf(old).find((c) => c.id === alias.id)
    if (!center || !same(before?.alias, center.alias)) set(aliasDraft, null)
  }
  if (!same(old?.host.usage.settings, s.host.usage.settings)) set(usage, null)
  if (old && old.name !== s.name) {
    set(myName, null)
    // 启动和配对共用本机名称。保留尚未提交的其他输入，清除已经保存过的旧值。
    const draft = read(deviceName)?.trim()
    if (draft === old.name || draft === s.name) set(deviceName, null)
  }
  const editing = read(pool)
  if (editing) {
    const { enabled, ids } = poolOf(s, editing.agent)
    const before = old && poolOf(old, editing.agent)
    if (!pooled(s).includes(editing.agent) || !same([before?.enabled, before?.ids], [enabled, ids]))
      set(pool, null)
  }
}

// 单中心旧状态没有编号时用空字符串表示，避免切换被误判。
function centerKey(s: State) {
  const list = centersOf(s)
  if (s.client.id) return s.client.id
  return list.length > 1 ? s.client.host : ''
}

export function receive(s: State, force = false) {
  const old = read(current)
  if (!force && old && s.rev < old.rev) return
  // 只作为中心的机器打开面板时直接看到中心。
  if (!old && s.client.status !== 'online' && (s.host.running || (s.host.autoStart && !s.client.saved)))
    set(page, 'center')
  const before = old ? centersOf(old) : []
  const now = centersOf(s)
  const switched =
    !!old &&
    (centerKey(old) !== centerKey(s) ||
      before.length !== now.length ||
      (s.client.status === 'pending' && old.client.status !== 'pending'))
  if (!old) {
    if (s.client.status !== 'idle' || s.client.saved) set(invitation, '')
  } else if (
    switched ||
    (s.client.status !== old.client.status &&
      (s.client.status === 'pending' || s.client.status === 'connecting'))
  ) {
    // 新中心或配对开始后收起添加表单，也不保留旧邀请。
    set(invitation, '')
    set(addingCenter, false)
  }
  if (old && switched) {
    set(openedHelp, '')
    set(workMore, false)
    set(usageExpanded, false)
    const draft = read(aliasDraft)
    if (draft?.kind === 'center') set(aliasDraft, null)
  }
  if (!s.cli && read(page) === 'runtimes') {
    set(page, s.host.running ? 'center' : 'work')
    go({ at: 'home' })
  }
  if (s.host.pending.length || s.host.invitation !== read(revealed)) set(revealed, '')
  if (old?.host.address !== s.host.address || old?.host.running !== s.host.running) {
    set(address, '')
    set(listenDraft, '')
  }
  if (old?.host.running && !s.host.running) {
    set(resume, null)
    set(membership, null)
    set(groupName, null)
    if (read(view).at === 'newGroup') go({ at: 'home' })
  }
  if (s.host.pending.length || !same(old?.host.listening, s.host.listening)) set(inviteDraft, '')
  // 同一已保存中心的自动重试不能打断本机移除。上线或切换中心后仍需重新确认。
  const active = read(confirm)
  const rowId = active.startsWith('forget:') ? active.slice(7) : ''
  const rowBefore = rowId ? before.find((c) => c.id === rowId) : undefined
  const rowAfter = rowId ? now.find((c) => c.id === rowId) : undefined
  const bounce = (a?: ClientState, b?: ClientState) =>
    !!a?.saved &&
    !!b?.saved &&
    ((a.status === 'offline' && b.status === 'connecting') ||
      (a.status === 'connecting' && b.status === 'offline'))
  if (
    old &&
    rowId &&
    (!rowAfter ||
      !rowAfter.saved ||
      (rowAfter.status !== rowBefore?.status && !bounce(rowBefore, rowAfter)))
  )
    set(confirm, '')
  const retrying = active === 'forget' && bounce(old?.client, s.client)
  if (old && active.startsWith('session/')) {
    const id = active.slice('session/'.length)
    const before = old.sessions.find((x) => x.id === id)
    const after = s.sessions.find((x) => x.id === id)
    if (!after || after.access !== before?.access || after.fullAccess !== before?.fullAccess)
      set(confirm, '')
  }
  if (old && active.startsWith('approval-session/')) {
    const id = active.slice('approval-session/'.length)
    const before = old.sessions.find((x) => x.approval?.id === id)
    const after = s.sessions.find((x) => x.approval?.id === id)
    if (
      !after ||
      after.approval?.id !== id ||
      after.access !== before?.access ||
      after.access !== 'ask' ||
      !same(before?.approval, after.approval)
    )
      set(confirm, '')
  }
  if (
    old &&
    ((!retrying && !rowId && s.client.status !== old.client.status) ||
      s.client.id !== old.client.id ||
      s.host.running !== old.host.running ||
      s.native.grantId !== old.native.grantId ||
      s.workspace?.path !== old.workspace?.path)
  )
    set(confirm, '')
  reconcile(old, s)
  set(current, s)
}

export function report(error: unknown) {
  const detail = error instanceof Error ? error.message : String(error)
  set(failure, detail.slice(0, 800) || '暂时无法连接插件，请刷新重试。')
}

// 只有打开中心页才检查本机登录。发现过程与配对、授权和停止会话互不阻塞。
export async function discover(ctx?: PanelContext) {
  const active = () => !ctx?.signal.aborted && read(page) === 'center'
  try {
    const s = await plugin.request('bridge.discoverPools')
    if (active()) receive(s)
  } catch (error) {
    if (active()) report(error)
  }
}

// 返回操作是否成功，供页面决定是否返回上一层。
export async function act(action: Action): Promise<boolean> {
  const revoke =
    (action.type === 'setFullAccess' || action.type === 'setSessionAccess') && !action.fullAccess
  if (read(revoking) || (!revoke && read(waiting))) return false
  if (revoke) set(revoking, true)
  else set(waiting, action.type === 'hostModels' ? action.agent : true)
  set(failure, '')
  set(confirm, '')
  try {
    const before = read(current)
    const s = await plugin.request('bridge.act', action)
    // Worker 重启后序号可能从零开始，手动刷新可接受没有更新事件打断的快照。
    receive(s, action.type === 'refresh' && before === read(current))
    if (!s.error && action.type === 'invite' && s.host.invitation) set(revealed, s.host.invitation)
    return !s.error
  } catch (error) {
    report(error)
    return false
  } finally {
    if (revoke) set(revoking, false)
    else set(waiting, false)
  }
}

export async function refresh() {
  await act({ type: 'refresh' })
  if (read(page) === 'center') await discover()
}
