export type ExtraAgent = 'cursor' | 'pi'
export type Provider = 'codex' | 'antigravity' | ExtraAgent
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
export type Device = { id: string; name: string; online: boolean; access: Access; update?: DeviceUpdate }
export type Pending = { id: string; name: string; code: string }
export type Message = { role: 'user' | 'assistant' | 'info' | 'tool'; text: string }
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
export type NativeCommand = 'codex' | 'antigravity'
export type NativeCommands = Partial<Record<NativeCommand, 'managed' | 'existing' | 'changed'>>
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
    running: boolean
    autoUpdate: boolean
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
    agents?: Provider[]
    catalog?: { agent: Provider; models: string[] }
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
    command: string
    status: 'idle' | 'armed' | 'active'
    expires: number
    fullAccess: boolean
    model: string
    path: string
  }
  chat: {
    grantId?: string
    agent?: ExtraAgent
    fullAccess: boolean
    status: 'idle' | 'starting' | 'ready' | 'busy'
    path: string
    model: string
    messages: Message[]
    approval: null | { kind?: 'edit'; id: string; command: string; cwd: string; reason: string }
  }
}
export type Action =
  | { type: 'retryRuntime' }
  | { type: 'hostModels' | 'workModels'; agent: Provider }
  | { type: 'setAccess'; id: string; agent: Provider; models: Grant }
  | { type: 'setAutoUpdate'; enabled: boolean }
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
  | {
      type: 'startChat'
      agent?: ExtraAgent
      workspaceId: string
      workspacePath: string
      model: string
      fullAccess?: boolean
      host?: string
    }
  | { type: 'send'; text: string }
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
      running: false,
      autoUpdate: true,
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
    chat: { fullAccess: false, status: 'idle', path: '', model: '', messages: [], approval: null }
  }
}
declare module 'orca' {
  interface PluginRequests {
    'bridge.state': { output: State }
    'bridge.act': { input: Action; output: State }
  }
  interface PluginPanelEvents {
    'bridge.changed': State
  }
}
