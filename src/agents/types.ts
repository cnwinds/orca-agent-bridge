import type { ModelCatalog } from '../core/models.ts'
import type { Image } from '../core/input.ts'
import type { Counts } from '../core/meter.ts'
import type { Code, Trace, Fault } from '../core/diagnostics.ts'

// 只在中心持有。标识绑定本机配置，适配器同时负责目录查询和会话执行。
export type Profile = { id: string; label: string; adapter: TextAgent }

export type WorkCall = (name: string, args: Record<string, unknown>) => Promise<string>

export type SessionActivity = {
  // 活动不携带正文。展示重试仅使用上游明确报告的次数。
  activity?: () => void
  retry?: (attempt?: number, maxAttempts?: number) => void
  retryEnd?: () => void
}

// 使用模型自带工具调用的多轮会话。上下文由智能体自己保存，工具一律转到工作机执行。
export type WorkChat = {
  // false 仅表示尚未交付，可以排队。交给上游后只凭实际接收信号确认，禁止自动重发。
  steer?: (text: string, images: readonly Image[], accepted: () => void) => boolean
  send: (
    input: SessionActivity & {
      model: string
      effort?: string
      text: string
      images?: readonly Image[]
      signal: AbortSignal
      delta: (text: string) => void
      // 模型正在生成非正文增量，仅通知进展，不传递内容。
      progress?: () => void
      steerReady?: () => void
      usage?: (counts: Counts) => void
    }
  ) => Promise<void>
  close: () => void
}

// 模型想用智能体自带的工具，请求已在执行前拦下。会话可以要求模型改用约定格式。
export class ToolRefused extends Error {}

// 只允许在首轮尚未交付消息时报告。执行途中失败不能再发送一次。
export class HookUnavailable extends Error {}

// 适配器生成的固定提示，可以原样展示。外部异常不得使用此类型，避免带出原始内容。
export class AgentError extends Error {
  readonly diagnostic?: Code
  constructor(message: string, diagnostic?: Code) {
    super(message)
    this.name = 'AgentError'
    this.diagnostic = diagnostic
  }
}
export const isAgentError = (value: unknown): value is AgentError => value instanceof AgentError

export type TextAgent = {
  id: string
  name: string
  requiresTools?: 2
  models: (signal?: AbortSignal) => Promise<ModelCatalog>
  run: (
    input: SessionActivity & {
      model: string
      effort?: string
      prompt: string
      cwd: string
      signal: AbortSignal
      usage?: (counts: Counts) => void
    }
  ) => Promise<string>
  // 支持原生工具时提供。未提供的智能体仍用 run 走文本协议。
  open?: (host: {
    workspace?: string
    model: string
    effort?: string
    windows: boolean
    tool: WorkCall
    openingSignal?: AbortSignal
    activity?: () => void
    // 会话已无法继续，例如进程退出。上下文随之丢失，不能悄悄重建。
    lost: (reason?: Fault) => void
    trace?: () => Trace | undefined
  }) => Promise<WorkChat>
}
