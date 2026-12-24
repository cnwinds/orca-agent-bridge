import type { Access, Grant, Provider, ExtraAgent } from '../protocol.ts'
import { cleanCatalog, safeModel, type ModelCatalog } from './models.ts'

import { providerIds as providers } from '../protocol.ts'
export { providers }
export function extraAgent(id: unknown): id is ExtraAgent {
  return provider(id) && id !== 'codex' && id !== 'antigravity'
}
export function provider(id: unknown): id is Provider {
  return typeof id === 'string' && providers.includes(id as Provider)
}
export function grant(value: unknown): Grant {
  if (value === '*') return '*'
  if (
    !Array.isArray(value) ||
    value.length > 256 ||
    value.some((m) => !safeModel(m) || !m || m === 'bridge-default')
  )
    throw Error('模型授权无效，最多指定 256 个模型。')
  return [...new Set<string>(value)]
}
export function restoreAccess(value: unknown): Access {
  const access: Access = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return access
  for (const [key, list] of Object.entries(value)) {
    if (!provider(key)) continue
    try {
      const rule = grant(list)
      if (rule.length) access[key] = rule
    } catch {
      /* 损坏的单项授权按关闭处理。 */
    }
  }
  return access
}
export const denied = '中心未授权此设备使用该智能体或模型，请在中心的「设备权限」中检查。'
export function allows(rule: Grant | undefined, model: string) {
  return rule === '*' || (!!model && Array.isArray(rule) && rule.includes(model))
}
export function restrict(catalog: ModelCatalog, rule: Grant | undefined) {
  const data = catalog.data.filter((r) => allows(rule, r.model))
  if (!data.length) throw Error(denied)
  return cleanCatalog({
    data,
    model: catalog.model,
    ...(data.some((r) => r.model === catalog.model) ? { effort: catalog.effort } : {})
  })
}
