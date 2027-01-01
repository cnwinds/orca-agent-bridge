import type { Extra } from './input.ts'
import type { Meter } from './meter.ts'
import type { Code, Trace } from './diagnostics.ts'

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
// 模型分派的子任务。running 是当前全部仍在进行的子任务，ended 只列刚结束的。
export type AgentsEvent = {
  type: 'agents'
  running: { id: string; name: string; startedAt: number }[]
  ended: Record<string, 'completed' | 'failed' | 'aborted'>
}
export type CodexEvent =
  | CommandEvent
  | AgentsEvent
  | { type: 'edit'; id: string; path: string; before: string; after: string }
  | {
      type: 'ready'
      model: string
      fullAccess?: boolean
      effort?: string
      // 保存在中心、以后可以恢复的 Codex 会话。
      thread?: string
      resumed?: boolean
      accountChanged?: true
    }
  | { type: 'delta'; text: string }
  | { type: 'tool'; text: string }
  | { type: 'approval'; id: string; command: string; cwd: string; reason: string }
  | { type: 'complete'; text: string }
  | { type: 'failure'; text: string; reason?: 'usageLimitExceeded' }
  | { type: 'closed'; text: string }

export type StartOptions = {
  trace?: () => Trace | undefined
  meter?: Meter
  expectedEmail?: string
  onLimited?: () => void
  nativeControls?: boolean
  fullAccess?: boolean
  // 工作机支持恢复会话和子任务状态。旧版工作机仍使用不保存的临时会话。
  persist?: boolean
  resume?: string
  testEndpoint?: string
  binary: string
  endpoint: string
  token: string
  environmentId: string
  workspace: string
  model: string
  cwd: string
  env: NodeJS.ProcessEnv
  emit: (event: CodexEvent, failure?: Code) => void
}

export interface AgentSession {
  start(): Promise<void>
  send(text: string, effort?: string, model?: string, extra?: Extra): Promise<void>
  approve(id: string, accept: boolean): void
  cancel(): void
  close(): void
}
