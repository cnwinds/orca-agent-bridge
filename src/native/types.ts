// 原生适配器仅能操作当前工作机明确授予的会话。
import type { CommandEvent } from '../core/api.ts'
import type { ChatProvider, combineModels } from './combined.ts'
import type { ModelCatalog } from '../core/models.ts'
export type NativeEvent =
  CommandEvent | { type: 'delta' | 'complete' | 'failure' | 'tool' | 'closed'; text: string }
export type NativeTarget = {
  piRoute?: (alias: string) => { agent: ChatProvider; model: string } | undefined
  direct?: boolean
  agyVersion?: string
  workspace: string
  model: string
  fullAccess: boolean
  catalog?: ModelCatalog
  combined?: ReturnType<typeof combineModels>
  open: (
    model: string,
    provider?: ChatProvider,
    reviewOnly?: boolean
  ) => Promise<{ model: string; effort?: string }>
  rejected?: (reason: string) => void
  send: (text: string, effort?: string, model?: string) => Promise<void>
  cancel: () => void
  stop: () => void
}
export type NativeServer = {
  receive(packet: unknown): void
  event(event: NativeEvent): void
  close(): void
}
