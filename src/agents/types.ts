import type { ModelCatalog } from '../core/models.ts'

export type TextAgent = {
  id: string
  name: string
  models: (signal?: AbortSignal) => Promise<ModelCatalog>
  run: (input: {
    model: string
    effort?: string
    prompt: string
    cwd: string
    signal: AbortSignal
  }) => Promise<string>
}
