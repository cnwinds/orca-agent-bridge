import type { Action, State } from '../protocol.ts'

export type Context = {
  state: State
  act: (action: Action) => Promise<State>
}

export class CommandError extends Error {}

export function safeError(message: string, fallback = '操作未完成，请检查插件状态和诊断记录。') {
  return /^[\u4e00-\u9fffA-Za-z0-9_ .，、。()（）：「」·–-]{1,480}$/.test(message) &&
    /[\u4e00-\u9fff]/.test(message)
    ? message
    : fallback
}
