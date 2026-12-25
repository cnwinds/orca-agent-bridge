// 原生窗口仅能操作当前工作机明确授予的会话。
import type { CommandEvent } from '../core/api.ts'
import type { ModelCatalog } from '../core/models.ts'
import type { Provider } from '../protocol.ts'

// lost 表示中心会话已结束而窗口仍可使用，下一条消息会重新接入。closed 表示授权已撤回。
export type NativeEvent =
  CommandEvent | { type: 'delta' | 'complete' | 'failure' | 'tool' | 'lost' | 'closed'; text: string }
export type NativeTarget = {
  catalog: ModelCatalog
  route: (alias: string) => { agent: Provider; model: string } | undefined
  open: (model: string, provider: Provider) => Promise<{ model: string; effort?: string }>
  send: (text: string, effort?: string, model?: string) => Promise<void>
  cancel: () => void
  stop: () => void
}
export type NativeServer = {
  receive(packet: unknown): void
  event(event: NativeEvent): void
  close(): void
}
