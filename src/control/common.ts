import type { Action, State } from '../protocol.ts'

export type Context = {
  state: State
  act: (action: Action) => Promise<State>
}

export class CommandError extends Error {}
