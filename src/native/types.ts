// 原生窗口仅能操作当前工作机明确授予的会话。
import type { AgentsEvent, CodexEvent, CommandEvent } from '../core/api.ts'
import type { Extra, Image } from '../core/input.ts'
import type { ModelCatalog } from '../core/models.ts'
import type { Provider, ResponseWait } from '../protocol.ts'

// lost 表示中心会话已结束而窗口仍可使用，下一条消息会重新接入。closed 表示授权已撤回。
export type NativeEvent =
  | { type: 'steering'; turn: string; state: 'ready' }
  | { type: 'steering'; turn: string; state: 'accepted' | 'deferred'; id: string }
  | CommandEvent
  | AgentsEvent
  | { type: 'compaction'; phase: 'started' | 'completed' | 'aborted' }
  | ({ type: 'responseWait' } & (ResponseWait | { phase: 'cleared' }))
  | Extract<CodexEvent, { type: 'failure' }>
  | { type: 'delta' | 'complete' | 'lost' | 'closed'; text: string }
  // notice 只是当时的提示，不写入聊天记录。
  | { type: 'tool'; text: string; notice?: true }
export type Opened = {
  model: string
  effort?: string
  thread?: string
  resumed?: boolean
  accountChanged?: true
}
// 一个 Pi Chat 窗口在工作机上的会话。各窗口互不影响。
export type NativeWindow = {
  // thread 是以前保存在中心的会话。resumed 为假时，中心已经没有它的上下文。
  open: (model: string, provider: Provider, thread?: string, source?: string) => Promise<Opened>
  send: (text: string, effort?: string, model?: string, extra?: Extra) => Promise<void>
  steer?: (turn: string, id: string, text: string, images: Image[]) => Promise<boolean>
  // 中心能否接收图片、长文本和早先的对话。
  readonly extended: boolean
  cancel: () => void
  stop: () => void
}
export type Route = {
  agent: Provider
  model: string
  effort?: string
  source?: string
  extended?: boolean
}
export type NativeTarget = NativeWindow & {
  catalog: ModelCatalog
  // 把启动参数里的模型名换成目录中的标识。
  find: (name: string) => string | undefined
  // effort 有值时，该条目固定使用这一档推理强度。
  route: (alias: string) => Route | undefined
}
export type NativeServer = {
  receive(packet: unknown): void
  event(event: NativeEvent): void
  // 丢掉已经记住的对话。文件由调用方删除。
  forget(): void
  close(): void
}
