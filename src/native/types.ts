// 原生适配器仅能操作当前工作机明确授予的会话。
export type NativeEvent = { type: 'delta' | 'complete' | 'failure' | 'tool' | 'closed'; text: string }
export type NativeTarget = {
  workspace: string
  model: string
  fullAccess: boolean
  open: (model: string) => Promise<{ model: string }>
  rejected?: (reason: string) => void
  send: (text: string) => Promise<void>
  cancel: () => void
  stop: () => void
}
export type NativeServer = {
  receive(packet: unknown): void
  event(event: NativeEvent): void
  close(): void
}
