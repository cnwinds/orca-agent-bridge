// 中心仅允许工作机请求本人在此电脑上的会话，不暴露通用 RPC。
export type CodexEvent =
  | { type: 'edit'; id: string; path: string; before: string; after: string }
  | { type: 'ready'; model: string; fullAccess?: boolean }
  | { type: 'delta'; text: string }
  | { type: 'tool'; text: string }
  | { type: 'approval'; id: string; command: string; cwd: string; reason: string }
  | { type: 'complete'; text: string }
  | { type: 'failure'; text: string }
  | { type: 'closed'; text: string }

export type StartOptions = {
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
  send(text: string): Promise<void>
  approve(id: string, accept: boolean): void
  cancel(): void
  close(): void
}
