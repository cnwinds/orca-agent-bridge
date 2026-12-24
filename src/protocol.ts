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
export const providerIds = Object.keys(agentNames) as Provider[]
export type ProfileAgent = 'cursor' | 'pi'
export type ExtraAgent = Exclude<Provider, 'codex' | 'antigravity'>
export type NativeCommand = 'codex' | 'antigravity' | ProfileAgent
export type HostedAgent = Exclude<Provider, NativeCommand>
export function hosted(id: Provider): id is HostedAgent {
  return id !== 'codex' && id !== 'antigravity' && id !== 'pi' && id !== 'cursor'
}
export function windowFor(id: Provider): NativeCommand {
  return hosted(id) ? 'pi' : id
}
export type Grant = '*' | string[]
export type Access = Partial<Record<Provider, Grant>>
export type DeviceUpdate = {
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
export type ModelSummary = {
  agent: Provider
  model: string
  effort: string
  turns: number
  tokens: number
  reported: number
}
export type UsageSummary = {
  turns: number
  tokens: number
  reported: number
  blocked: number
  models: ModelSummary[]
}
export type DeviceUsage = {
  limit: DeviceLimit
  today: UsageSummary
  seven: UsageSummary
  month: UsageSummary
  status: string
}
export type UsageView = { settings: UsageSettings; error?: string; groups: UsageGroup[] }
export function defaultUsage(): UsageSettings {
  return { mode: 'off', reserve: 20, weekend: 25, auto: true, hourly: 60, steps: 13 }
}
export function defaultLimit(): DeviceLimit {
  return { weight: 2, daily: 0, paused: false }
}
export type Device = {
  usage?: DeviceUsage
  id: string
  name: string
  online: boolean
  access: Access
  update?: DeviceUpdate
}
export type Pending = { id: string; name: string; code: string }
export type RuntimeStatus = {
  status: 'checking' | 'downloading' | 'verifying' | 'ready' | 'error'
  source: 'system' | 'managed' | ''
  received: number
  total: number
  message: string
}
export type Remember = 'once' | 'project' | 'all'
export type UpdateMode = 'off' | 'auto' | 'center'
export type UpdateState = {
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
export type State = {
  nativeCommands?: NativeCommands
  updates: UpdateState
  remembered: { count: number; all: boolean; current: boolean }

  runtime: RuntimeStatus
  rev: number
  name: string
  version: string
  error: string
  workspace: { id: string; name: string; path: string } | null
  host: {
    usage: UsageView
    running: boolean
    autoUpdate: boolean
    codexPool: PoolState
    profilePools: Record<ProfileAgent, PoolState>
    autoStart: boolean
    address: string
    port: number
    addresses: string[]
    invitation: string
    expires: number
    pending: Pending[]
    devices: Device[]
    catalog?: { agent: Provider; models: { model: string; displayName: string }[] }
  }
  client: {
    direct?: boolean
    configuring?: boolean
    agents?: Provider[]
    status: 'idle' | 'connecting' | 'pending' | 'online' | 'offline'
    code: string
    host: string
    saved: boolean
  }
  native: {
    grantId?: string
    providers?: Provider[]
    agent?: ExtraAgent
    agy?: boolean
    both?: boolean
    blocked?: string
    automatic?: boolean
    effort?: string
    modelLabel?: string
    command: string
    status: 'idle' | 'armed' | 'active'
    expires: number
    fullAccess: boolean
    model: string
    path: string
  }
  chat: {
    waitSeconds?: number
    agent?: ExtraAgent
    fullAccess: boolean
    status: 'idle' | 'starting' | 'ready' | 'busy'
    path: string
    model: string
    approval: null | { kind?: 'edit'; id: string; command: string; cwd: string; reason: string }
  }
}
export type Action =
  | { type: 'setUsage'; settings: UsageSettings }
  | { type: 'setDeviceLimit'; id: string; limit: DeviceLimit }
  | { type: 'retryRuntime' }
  | { type: 'hostModels'; agent: Provider }
  | { type: 'setAccess'; id: string; agent: Provider; models: Grant }
  | { type: 'setAutoUpdate'; enabled: boolean }
  | { type: 'loadProfiles'; agent: ProfileAgent }
  | { type: 'setProfilePool'; agent: ProfileAgent; enabled: boolean; ids: string[] }
  | { type: 'loadCodexAccounts' }
  | { type: 'setCodexPool'; enabled: boolean; ids: string[] }
  | { type: 'updateDevice'; id: string; current: string; target: string }
  | { type: 'setFullAccess'; fullAccess: boolean; grantId: string }
  | { type: 'clearRemembered' }
  | { type: 'prepareNative' }
  | { type: 'configureCommands'; target: NativeCommand | 'both' }
  | { type: 'restoreCommand'; target: NativeCommand }
  | { type: 'restoreNativeLocal' }
  | {
      type: 'armNative'
      providers?: Provider[]
      agent?: ExtraAgent
      agy?: boolean
      both?: boolean
      remember?: Remember
      host: string
      workspaceId: string
      workspacePath: string
      model: string
      fullAccess: boolean
    }
  | { type: 'startHost'; address: string; port: number; name: string; autoStart: boolean }
  | {
      type:
        | 'stopHost'
        | 'invite'
        | 'refresh'
        | 'disconnect'
        | 'forget'
        | 'reconnect'
        | 'stopChat'
        | 'cancel'
        | 'clearError'
    }
  | { type: 'decide'; id: string; accept: boolean }
  | { type: 'revoke'; id: string }
  | { type: 'pair'; invitation: string; name: string }
  | { type: 'approve'; id: string; accept: boolean }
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
    remembered: { count: 0, all: false, current: false },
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
      invitation: '',
      expires: 0,
      pending: [],
      devices: []
    },
    client: { status: 'idle', code: '', host: '', saved: false },
    native: { command: '', status: 'idle', expires: 0, fullAccess: false, model: '', path: '' },
    chat: { fullAccess: false, status: 'idle', path: '', model: '', approval: null }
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
