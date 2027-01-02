import type { Extra, Image } from './input.ts'
import type { Meter } from './meter.ts'
import type { Code, Trace } from './diagnostics.ts'
import type { ResponseWait } from '../protocol.ts'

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
// 序号仅在本轮有效，不发送 Codex 的线程、条目编号或压缩内容。
export type CompactionEvent = {
  type: 'compaction'
  phase: 'started' | 'completed'
  sequence: number
  // 仅旧中心报告压缩的独立上限。
  timeoutSeconds?: number
}
export type ResponseWaitEvent = { type: 'responseWait'; sequence: number } & (
  ResponseWait | { phase: 'cleared' }
)
export type CodexEvent =
  | CommandEvent
  | AgentsEvent
  | CompactionEvent
  | ResponseWaitEvent
  | { type: 'edit'; id: string; path: string; before: string; after: string }
  | {
      type: 'ready'
      model: string
      fullAccess?: boolean
      effort?: string
      // 保存在中心、以后可以恢复的 Codex 会话。
      thread?: string
      resumed?: boolean
      toolsChanged?: true
      accountChanged?: true
    }
  | { type: 'delta'; text: string }
  | { type: 'tool'; text: string; notice?: true }
  | { type: 'approval'; id: string; command: string; cwd: string; reason: string }
  | { type: 'complete'; text: string }
  | { type: 'failure'; text: string; reason?: 'usageLimitExceeded' }
  | { type: 'closed'; text: string }

export type StartOptions = {
  onSteerReady?: () => void
  // 仅支持实时权限查询的直连工作机提供。结果只用于告知模型。
  queryAccess?: (id: string) => void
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

export type EditFailure = 'preview_limit' | 'invalid_request' | 'conflict' | 'permission_denied'
export interface AgentSession {
  // 只有明确未写入时才允许工作机改为排队。回调对应本次输入，不得复用到下一轮。
  steer?(text: string, images: Image[], accepted: () => void, deferred: () => void): boolean
  start(): Promise<void>
  send(text: string, effort?: string, model?: string, extra?: Extra): Promise<void>
  approve(id: string, accept: boolean, editFailure?: EditFailure): void
  cancel(): void
  close(): void
}
