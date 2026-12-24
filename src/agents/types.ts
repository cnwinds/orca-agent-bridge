import type { ModelCatalog } from '../core/models.ts'
import type { Counts } from '../core/meter.ts'

// 只在中心持有。标识绑定本机配置，适配器同时负责目录查询和会话执行。
export type Profile = { id: string; label: string; adapter: TextAgent }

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
    usage?: (counts: Counts) => void
  }) => Promise<string>
}
