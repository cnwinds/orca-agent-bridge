// 原生窗口仅能操作当前工作机明确授予的会话。
import type { CommandEvent } from '../core/api.ts'
import type { ModelCatalog } from '../core/models.ts'
import type { Provider } from '../protocol.ts'

// lost 表示中心会话已结束而窗口仍可使用，下一条消息会重新接入。closed 表示授权已撤回。
export type NativeEvent =
  CommandEvent | { type: 'delta' | 'complete' | 'failure' | 'tool' | 'lost' | 'closed'; text: string }
// 一个 Pi Chat 窗口在工作机上的会话。各窗口互不影响。
export type NativeWindow = {
  open: (model: string, provider: Provider) => Promise<{ model: string; effort?: string }>
  send: (text: string, effort?: string, model?: string) => Promise<void>
  cancel: () => void
  stop: () => void
}
export type NativeTarget = NativeWindow & {
  catalog: ModelCatalog
  // 把启动参数里的模型名换成目录中的标识。
  find: (name: string) => string | undefined
  route: (alias: string) => { agent: Provider; model: string } | undefined
}
export type NativeServer = {
  receive(packet: unknown): void
  event(event: NativeEvent): void
  close(): void
}
