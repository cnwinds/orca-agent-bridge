import type { Meter } from './meter.ts'

// 中心仅允许工作机请求本人在此电脑上的会话，不暴露通用 RPC。
export type CommandEvent = {
  type: 'command'
  text: string
  id: string
  cwd: string
  status: 'inProgress' | 'completed' | 'failed' | 'declined'
  exitCode?: number
  durationMs?: number
  output?: string
}
export type CodexEvent =
  | CommandEvent
  | { type: 'edit'; id: string; path: string; before: string; after: string }
  | { type: 'ready'; model: string; fullAccess?: boolean; effort?: string }
  | { type: 'delta'; text: string }
  | { type: 'tool'; text: string }
  | { type: 'approval'; id: string; command: string; cwd: string; reason: string }
  | { type: 'complete'; text: string }
  | { type: 'failure'; text: string }
  | { type: 'closed'; text: string }

export type StartOptions = {
  meter?: Meter
  expectedEmail?: string
  onLimited?: () => void
  nativeControls?: boolean
  fullAccess?: boolean
  testEndpoint?: string
  binary: string
  endpoint: string
  token: string
  environmentId: string
  workspace: string
  model: string
  cwd: string
  env: NodeJS.ProcessEnv
  emit: (event: CodexEvent) => void
}

export interface AgentSession {
  start(): Promise<void>
  send(text: string, effort?: string, model?: string): Promise<void>
  approve(id: string, accept: boolean): void
  cancel(): void
  close(): void
}
