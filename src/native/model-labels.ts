import { safeModel, type BridgeModel, type ModelCatalog } from '../core/models.ts'
import type { Provider } from '../protocol.ts'

// 只改工作机的显示副本。RPC、权限、用量和缓存始终使用原始模型 ID。
function linked(name: string) {
  return '🔗 ' + name.replace(/^(?:🔗\s*)+/u, '')
}

function piName(row: BridgeModel, id: string) {
  const name = row.displayName
  if (name && name !== row.model && name !== id) return name
  // 旧中心只发送供应商/模型 ID。未知系列和嵌套 ID 保持原样。
  const family = /^(glm|minimax|deepseek)[-_](.+)$/i.exec(id)
  if (!family) return id
  const brand = { glm: 'GLM', minimax: 'MiniMax', deepseek: 'DeepSeek' }[
    family[1].toLowerCase() as 'glm' | 'minimax' | 'deepseek'
  ]
  return brand + ' ' + family[2].replace(/[-_]/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase())
}

export function windowModels(agent: Provider, catalog?: ModelCatalog, locked = ''): BridgeModel[] {
  const rows = catalog?.data.filter((row) => !locked || row.model === locked) ?? []
  if (agent !== 'pi') return rows.map((row) => ({ ...row, displayName: linked(row.displayName) }))

  // 只比较当前窗口可选的模型，避免从重名标记泄露未授权的供应商。
  const visible = rows.filter(
    (row) =>
      safeModel(row.model) &&
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9]/.test(row.model) &&
      !row.model.startsWith('unknown/')
  )
  const groups = new Map<string, Map<string, number>>()
  const entries = visible.map((row) => {
    const i = row.model.indexOf('/')
    const provider = row.model.slice(0, i)
    const id = row.model.slice(i + 1)
    const name = linked(piName(row, id))
    const key = name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
    const providers = groups.get(key) ?? new Map<string, number>()
    providers.set(provider, (providers.get(provider) ?? 0) + 1)
    groups.set(key, providers)
    return { row, provider, id, name, providers }
  })
  return entries.map(({ row, provider, id, name, providers }) => {
    const source = providers.size > 1 ? ' · ' + provider : ''
    const suffix = providers.get(provider)! > 1 ? ' · ' + id : ''
    return { ...row, displayName: name + source + suffix }
  })
}
