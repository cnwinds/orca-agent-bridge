export const agentNames = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  pi: 'Pi',
  dsh: 'DSH',
  opencode: 'OpenCode',
  claude: 'Claude',
  gemini: 'Gemini',
  kimi: 'Kimi',
  kiro: 'Kiro'
} as const
export type Provider = keyof typeof agentNames
export type DiagnosticStep = {
  ms: number
  phase: string
  tool?: string
  seq?: number
  reason?: string
  exit?: number
}
export type Diagnostic = {
  at: number
  ref: string
  side: 'center' | 'work'
  level: 'error' | 'warning'
  code: string
  stage: string
  version: string
  device?: string
  agent?: Provider
  model?: string
  effort?: string
  cli?: string
  mode?: string
  elapsed?: number
  delivered?: boolean
  confirmed?: boolean
  canContinue?: boolean
  last?: string
  tool?: string
  fullAccess?: boolean
  toolPhase?: string
  toolReason?: string
  toolSeq?: number
  toolMs?: number
  toolExit?: number
  connection?: string
  steps?: DiagnosticStep[]
  stoppedBy?: string
  exit?: number
  signal?: string
  http?: number
  target?: string
  installed?: string
  updateStep?: string
  failedStep?: string
  systemCode?: string
  runtimeStep?: string
  runtimeReason?: string
  windowsBuild?: number
}
export type DiagnosticQuery = {
  since?: number
  agent?: Provider
  code?: string
  ref?: string
  device?: string
  offset?: number
}
export type DiagnosticPage = {
  rows: (Diagnostic & { message: string })[]
  total: number
  dropped: number
  volatile: boolean
  devices: { id: string; name: string }[]
  codes: string[]
}
export const providerIds = Object.keys(agentNames) as Provider[]
export type ProfileAgent = 'cursor' | 'pi'
export type ExtraAgent = Exclude<Provider, 'codex' | 'antigravity'>
// 中心模型只接入 Pi Chat。其余三项仅用来还原旧版本改过的 Command。
export type NativeCommand = 'codex' | 'antigravity' | ProfileAgent
export type Grant = '*' | string[]
export type Access = Partial<Record<Provider, Grant>>
export type DeviceUpdate = {
  source?: 'git' | 'folder'
  canSwitchSource?: boolean
  manualFolderOnly?: boolean
  needsSourceChange?: boolean
  failure?: { ref?: string; code: string; message: string }
  managed?: boolean
  version: string
  target: string
  phase:
    | 'current'
    | 'available'
    | 'disabled'
    | 'downloading'
    | 'waiting'
    | 'installing'
    | 'error'
    | 'unavailable'
    | 'newer'
    | 'requesting'
    | 'offline'
  percent: number
  canUpdate: boolean
}
export type UsageSettings = {
  mode: 'off' | 'observe' | 'smart' | 'fixed'
  reserve: number
  weekend: number
  auto: boolean
  hourly: number
  steps: number
}
export type DeviceLimit = { weight: 1 | 2 | 3; daily: number; paused: boolean }
export type UsageGroup = {
  label: string
  rate: number
  reason: string
  short?: number
  week?: number
  target?: number
  left?: number
  weekend?: number
  at: number
}
export type UsageTotals = {
  turns: number
  tokens: number
  reported: number
  // 输入含缓存。uncached 仅统计能确定未命中的部分，差额为缓存情况未知的输入。
  input: number
  uncached: number
  cached: number
  output: number
  priced: number
  nanoUsd: number
}
export type ModelSummary = UsageTotals & {
  agent: Provider
  model: string
  effort: string
}
export type UsageSummary = UsageTotals & {
  blocked: number
  models: ModelSummary[]
}
export const usagePeriods = [
  { value: 'today', label: '今日' },
  { value: 'yesterday', label: '昨日' },
  { value: 'week', label: '本周' },
  { value: 'seven', label: '7日' },
  { value: 'month', label: '本月' }
] as const
export type UsagePeriod = (typeof usagePeriods)[number]['value']
export type OwnUsage = Record<UsagePeriod, UsageSummary> | 'off' | 'error'
export type DeviceUsage = Record<UsagePeriod, UsageSummary> & {
  limit: DeviceLimit
  status: string
}
export type UsageView = { settings: UsageSettings; error?: string; groups: UsageGroup[] }
export function defaultUsage(): UsageSettings {
  return { mode: 'observe', reserve: 20, weekend: 25, auto: true, hourly: 60, steps: 13 }
}
export function defaultLimit(): DeviceLimit {
  return { weight: 2, daily: 0, paused: false }
}
export type Device = {
  groupId?: string
  alias?: string
  canRelay?: boolean
  relays?: string[]
  usage?: DeviceUsage
  id: string
  name: string
  online: boolean
  access: Access
  update?: DeviceUpdate
}
export type DeviceGroup = Pick<Device, 'id' | 'name' | 'access' | 'relays'>

// 调整模型和切换分组使用相同的断线判定，面板可在保存前提示影响。
type ModelPermissions = Pick<Device, 'access' | 'relays'>
export function reducesModels(before: ModelPermissions, after: ModelPermissions) {
  return (
    providerIds.some((id) => {
      const old = before.access[id]
      const next = after.access[id]
      return next !== '*' && (old === '*' || old?.some((m) => !next?.includes(m)))
    }) || !!before.relays?.some((id) => !after.relays?.includes(id))
  )
}
export type Pending = { id: string; name: string; code: string }
export type CliId = Exclude<Provider, 'gemini' | 'kimi'> | 'node'
export type CliPolicy = 'stable' | 'pinned' | 'beta'
export type CliItem = {
  id: CliId
  version: string
  current?: string
  source?: 'system' | 'managed'
  status: 'idle' | 'checking' | 'downloading' | 'verifying' | 'ready' | 'error' | 'pending' | 'login'
  message: string
  manual?: boolean
  received?: number
  total?: number
  login?: string
  loginHelp?: string
  previous?: string
  policy: CliPolicy
}
export type RuntimeStatus = {
  status: 'idle' | 'checking' | 'downloading' | 'verifying' | 'ready' | 'error'
  source: 'system' | 'managed' | ''
  received: number
  total: number
  message: string
}
export type UpdateMode = 'off' | 'auto' | 'center'
export type UpdateState = {
  source?: 'git' | 'folder'
  mode: UpdateMode
  current: string
  offered: string
  status: 'idle' | 'downloading' | 'ready' | 'installing' | 'error'
  message: string
  percent: number
}
export type NativeCommands = Partial<Record<NativeCommand, 'managed' | 'existing' | 'changed'>>
export type PoolState = {
  enabled: boolean
  ids: string[]
  accounts?: {
    id: string
    label: string
    session?: number
    weekly?: number
    busy: number
    limited?: boolean
    unavailable?: boolean
    plan?: string
  }[]
  error?: string
}
// 由工作机队列计时，重复展示审批卡不重新起算。
export const approvalTimeoutSeconds = 90
export type Approval = { kind?: 'edit'; id: string; command: string; cwd: string; reason: string }
export type AccessScope = 'ask' | 'session' | 'project' | 'relay'
export type ResponseWait = {
  phase: 'waiting' | 'retrying'
  elapsedSeconds: number
  attempt?: number
  maxAttempts?: number
}
// 一个 Pi Chat 窗口对应一个会话。会话绑定窗口所在的项目，与侧栏当前项目无关。
export type Session = {
  center?: string
  centerId?: string
  id: string
  project: string
  path: string
  agent: Provider
  model: string
  label?: string
  effort?: string
  status: 'starting' | 'ready' | 'busy'
  // 当前执行器的真实权限与下轮生效的授权分开，避免把待切换显示为已生效。
  access?: AccessScope
  fullAccess: boolean
  waitSeconds?: number
  compaction?: { elapsedSeconds: number; timeoutSeconds?: number }
  responseWait?: ResponseWait
  approval: Approval | null
}
export type ClientState = {
  id?: string
  title?: string
  ready?: boolean
  hasRelays?: boolean
  alias?: string
  usage?: OwnUsage
  canRelay?: boolean
  configuring?: boolean
  agents?: Provider[]
  catalogErrors?: Partial<Record<Provider, string>>
  status: 'idle' | 'connecting' | 'pending' | 'online' | 'offline'
  code: string
  host: string
  saved: boolean
  chats?: number
}
export type State = {
  cli?: { items: CliItem[]; message: string; checking: boolean }
  diagnostics?: DiagnosticPage
  nativeCommands?: NativeCommands
  updates: UpdateState
  runtime: RuntimeStatus
  rev: number
  name: string
  version: string
  error: string
  workspace: { id: string; name: string; path: string } | null
  host: {
    relayModels?: { id: string; name: string }[]
    usage: UsageView
    running: boolean
    autoUpdate: boolean
    codexPool: PoolState
    profilePools: Record<ProfileAgent, PoolState>
    autoStart: boolean
    address: string
    port: number
    addresses: string[]
    interfaces: { name: string; address: string }[]
    listening: string[]
    inviteAddress: string
    invitation: string
    expires: number
    pending: Pending[]
    devices: Device[]
    groups: DeviceGroup[]
    catalog?: {
      agent: Provider
      toolMode?: 'native' | 'text' | 'mixed'
      models: { model: string; displayName: string }[]
    }
  }
  centers: ClientState[]
  client: ClientState
  // fullAccess 和 grantId 只针对侧栏的当前项目，没有打开项目时不提供 grantId。
  native: {
    status: 'idle' | 'armed'
    grantId?: string
    providers?: Provider[]
    fullAccess: boolean
    path: string
  }
  sessions: Session[]
}
export type Action =
  | { type: 'cliAction'; id: CliId; op: 'prepare' | 'cancel' | 'rollback' | 'login' | 'check' }
  | { type: 'cliPolicy'; id: CliId; policy: CliPolicy }
  | { type: 'cliRefresh' }
  | { type: 'selectCenter'; id: string }
  | { type: 'renameCenter' | 'renameDevice'; id: string; alias: string }
  | { type: 'createGroup'; name: string; deviceId?: string }
  | { type: 'renameGroup'; id: string; name: string }
  | { type: 'deleteGroup'; id: string }
  | { type: 'setDeviceGroup'; id: string; groupId: string | null }
  | { type: 'setGroupAccess'; id: string; agent: Provider; models: Grant }
  | { type: 'setGroupRelays'; id: string; models: string[] }
  | { type: 'setRelay'; id: string; enabled: boolean }
  | { type: 'setRelays'; id: string; models: string[] }
  | { type: 'disconnect' | 'reconnect'; centerId?: string }
  | { type: 'forget'; centerId?: string; offlineOnly?: boolean }
  | { type: 'diagnostics'; query: DiagnosticQuery }
  | { type: 'clearDiagnostics' }
  | { type: 'copyDiagnostics'; rows: Pick<Diagnostic, 'at' | 'code' | 'ref'>[] }
  | { type: 'setUsage'; settings: UsageSettings }
  | { type: 'setDeviceLimit'; id: string; limit: DeviceLimit }
  | { type: 'retryRuntime' }
  | { type: 'hostModels'; agent: Provider }
  | { type: 'setAccess'; id: string; agent: Provider; models: Grant }
  | { type: 'setAutoUpdate'; enabled: boolean }
  | { type: 'setName'; name: string }
  | { type: 'loadProfiles'; agent: ProfileAgent }
  | { type: 'setProfilePool'; agent: ProfileAgent; enabled: boolean; ids: string[] }
  | { type: 'loadCodexAccounts' }
  | { type: 'setCodexPool'; enabled: boolean; ids: string[] }
  | { type: 'updateDevice'; id: string; current: string; target: string }
  | { type: 'setFullAccess'; fullAccess: boolean; grantId: string }
  | { type: 'setSessionAccess'; id: string; fullAccess: boolean }
  | { type: 'keepCommand'; target: NativeCommand }
  | { type: 'startHost'; address: string; port: number; name: string; autoStart: boolean }
  | { type: 'listenHost'; address: string }
  | { type: 'invite'; address?: string }
  | {
      type: 'stopHost' | 'refresh' | 'clearError' | 'clearHistory'
    }
  | { type: 'cancel'; id: string }
  | { type: 'decide'; id: string; accept: boolean; code?: string; groupId?: string }
  | { type: 'revoke'; id: string }
  | { type: 'pair'; invitation: string; name: string }
  | { type: 'approve'; id: string; accept: boolean; scope?: 'session'; via?: 'control' }
export function initialState(): State {
  return {
    updates: {
      mode: 'off',
      current: '',
      offered: '',
      status: 'idle',
      message: '',
      percent: 0
    },
    runtime: { status: 'checking', source: '', received: 0, total: 0, message: '' },
    rev: 0,
    name: '',
    version: '',
    error: '',
    workspace: null,
    host: {
      usage: { settings: defaultUsage(), groups: [] },
      running: false,
      autoUpdate: true,
      codexPool: { enabled: false, ids: [] },
      profilePools: { cursor: { enabled: false, ids: [] }, pi: { enabled: false, ids: [] } },
      autoStart: false,
      address: '',
      port: 47681,
      addresses: [],
      interfaces: [],
      listening: [],
      inviteAddress: '',
      invitation: '',
      expires: 0,
      pending: [],
      devices: [],
      groups: []
    },
    centers: [],
    client: { status: 'idle', code: '', host: '', saved: false },
    native: { status: 'idle', fullAccess: false, path: '' },
    sessions: []
  }
}
declare module 'orca' {
  interface PluginRequests {
    'bridge.state': { output: State }
    'bridge.discoverPools': { output: State }
    'bridge.act': { input: Action; output: State }
  }
  interface PluginPanelEvents {
    'bridge.changed': State
  }
}
