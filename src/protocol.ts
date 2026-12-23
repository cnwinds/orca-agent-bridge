export type Device = { id: string; name: string; online: boolean }
export type Pending = { id: string; name: string; code: string }
export type Message = { role: 'user' | 'assistant' | 'info' | 'tool'; text: string }
export type State = {
  rev: number
  name: string
  version: string
  error: string
  workspace: { id: string; name: string; path: string } | null
  host: {
    running: boolean
    autoStart: boolean
    address: string
    port: number
    addresses: string[]
    invitation: string
    expires: number
    pending: Pending[]
    devices: Device[]
  }
  client: {
    status: 'idle' | 'connecting' | 'pending' | 'online' | 'offline'
    code: string
    host: string
    saved: boolean
  }
  chat: {
    status: 'idle' | 'starting' | 'ready' | 'busy'
    path: string
    model: string
    messages: Message[]
    approval: null | { kind?: 'edit'; id: string; command: string; cwd: string; reason: string }
  }
}
export type Action =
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
  | { type: 'startChat'; workspaceId: string; workspacePath: string; model: string }
  | { type: 'send'; text: string }
  | { type: 'approve'; id: string; accept: boolean }
export function initialState(): State {
  return {
    rev: 0,
    name: '',
    version: '',
    error: '',
    workspace: null,
    host: {
      running: false,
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
    chat: { status: 'idle', path: '', model: '', messages: [], approval: null }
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
