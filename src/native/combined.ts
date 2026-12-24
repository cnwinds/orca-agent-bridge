import { createHash } from 'node:crypto'
import { cleanCatalog, safeModel, type BridgeModel, type ModelCatalog } from '../core/models.ts'
import type { Provider } from '../protocol.ts'

export type ChatProvider = Exclude<Provider, 'antigravity'>
type Source = { provider: ChatProvider; catalog: ModelCatalog }
type Route = { provider: ChatProvider; model: string }
import { agentNames as names } from '../protocol.ts'
const missing = () => Error('此模型未在当前授权列表中，请在原生 Chat 重新选择。')

// Orca 会记住模型 ID。Codex 原名保留，命名空间内的同名项即使单独授权也要转义。
function modelId(provider: ChatProvider, model: string) {
  if (provider === 'codex' && !/^bridge-[a-z]+\//.test(model)) return model
  const prefix = 'bridge-' + provider + '/'
  if (safeModel(prefix + model)) return prefix + model
  // 原始模型必须以字母或数字开头，短摘要前的连字符令两种编码互不重叠。
  return prefix + '-' + createHash('sha256').update(model).digest('hex').slice(0, 32)
}

export function combineModels(input: Source[]) {
  const seen = new Set<ChatProvider>()
  const groups = input.map(({ provider, catalog }) => {
    if (!Object.hasOwn(names, provider) || String(provider) === 'antigravity' || seen.has(provider))
      throw Error('原生服务无效或重复。')
    seen.add(provider)
    const source = cleanCatalog(catalog)
    return { provider, source, count: source.data.length }
  })
  const preferred = groups.find((g) => g.provider === 'codex') ?? groups[0]
  if (!preferred) throw missing()

  // Orca 最多读取 20 页，每页 100 项。小目录用不完的名额均分给其余目录。
  let left = 2000
  const smallest = [...groups].sort((a, b) => a.count - b.count)
  for (const [i, group] of smallest.entries()) {
    group.count = Math.min(group.count, Math.ceil(left / (groups.length - i)))
    left -= group.count
  }
  const routes = new Map<string, Route>()
  const data: BridgeModel[] = []
  for (const { provider, source, count } of groups) {
    // 即使目录截断，也保留每个智能体的默认模型。
    const rows = source.data.sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    for (const row of rows.slice(0, count)) {
      const id = modelId(provider, row.model)
      if (routes.has(id)) throw Error('原生模型标识重复，请重新获取模型列表。')
      routes.set(id, { provider, model: row.model })
      data.push({
        ...row,
        model: id,
        displayName: names[provider] + ' · ' + row.displayName,
        isDefault: preferred.provider === provider && row.isDefault,
        ...(row.isDefault && source.effort ? { defaultReasoningEffort: source.effort } : {})
      })
    }
  }
  const defaultId = modelId(preferred.provider, preferred.source.model)
  const catalog: ModelCatalog = {
    data,
    model: defaultId,
    ...(preferred.source.effort ? { effort: preferred.source.effort } : {})
  }
  return {
    catalog,
    resolve(id: string): Route {
      const route = routes.get(id === '' || id === 'bridge-default' ? defaultId : id)
      if (!route) throw missing()
      return { ...route }
    },
    alias(provider: ChatProvider, model: string): string {
      const id = modelId(provider, model)
      const route = routes.get(id)
      if (route?.provider !== provider || route.model !== model) throw missing()
      return id
    }
  }
}
