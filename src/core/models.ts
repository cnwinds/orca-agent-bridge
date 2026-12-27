// 仅整理原生 Chat 需要的模型字段，不传递中心的账号、原始配置、服务地址和插件列表。
export type BridgeModel = {
  model: string
  displayName: string
  isDefault: boolean
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[]
  defaultReasoningEffort?: string
  // 能否接收图片。旧版中心不提供，按不支持处理。
  images?: boolean
}
export type ModelCatalog = {
  data: BridgeModel[]
  model: string
  effort?: string
  // 仅供中心面板显示，实际通道仍需和每台工作机逐会话协商。
  toolMode?: 'native' | 'text' | 'mixed'
}

export const safeModel = (model: unknown): model is string =>
  typeof model === 'string' && (!model || /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,95}$/.test(model))

// Pi 允许用户将普通供应商命名为 relay，只保留中转编号的完整格式。
export const isRelay = (model: string) => /^relay\/[0-9a-f]{64}$/.test(model)

// Codex 除内置档位外允许模型定义新值，最终由中心目录决定可选范围。
export const safeEffort = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,39}$/.test(value)
function obj(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === 'object' && !Array.isArray(x)
}
function label(value: unknown, max: number) {
  return typeof value === 'string' && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)
    ? value.slice(0, max).trim()
    : ''
}
export function supportsEffort(row: BridgeModel | undefined, effort: unknown): effort is string {
  return safeEffort(effort) && !!row?.supportedReasoningEfforts.some((e) => e.reasoningEffort === effort)
}

export function cleanCatalog(input: unknown): ModelCatalog {
  if (!obj(input) || !Array.isArray(input.data)) throw Error('中心没有返回模型列表。')
  const data: BridgeModel[] = []
  const ids = new Set<string>()
  for (const raw of input.data.slice(0, 2000)) {
    if (!obj(raw) || raw.hidden === true) continue
    const model = raw.model || raw.id
    if (!safeModel(model) || !model || model === 'bridge-default' || ids.has(model)) continue
    ids.add(model)
    const row: BridgeModel = {
      model,
      displayName: label(raw.displayName, 100) || model,
      isDefault: false,
      supportedReasoningEfforts: [],
      // Codex 用 inputModalities 表示，其余来源已经整理成同一个字段。
      ...((Array.isArray(raw.inputModalities)
        ? raw.inputModalities.includes('image')
        : raw.images === true) && { images: true })
    }
    if (Array.isArray(raw.supportedReasoningEfforts)) {
      for (const option of raw.supportedReasoningEfforts.slice(0, 24)) {
        if (
          !obj(option) ||
          !safeEffort(option.reasoningEffort) ||
          supportsEffort(row, option.reasoningEffort)
        )
          continue
        row.supportedReasoningEfforts.push({
          reasoningEffort: option.reasoningEffort,
          description: label(option.description, 150)
        })
      }
    }
    if (supportsEffort(row, raw.defaultReasoningEffort))
      row.defaultReasoningEffort = raw.defaultReasoningEffort
    row.isDefault = raw.isDefault === true
    data.push(row)
  }
  const current = data.find((r) => r.model === input.model) ?? data.find((r) => r.isDefault) ?? data[0]
  if (!current) throw Error('中心没有可用模型。')
  for (const row of data) row.isDefault = row === current
  const effort = supportsEffort(current, input.effort) ? input.effort : current.defaultReasoningEffort
  return { data, model: current.model, ...(effort ? { effort } : {}) }
}
