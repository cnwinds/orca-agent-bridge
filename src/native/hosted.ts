import { createHash } from 'node:crypto'
import { agentNames, providerIds, type Provider } from '../protocol.ts'
import type { BridgeModel, ModelCatalog } from '../core/models.ts'
import type { Windows } from '../core/native-catalog.ts'
import { piModels } from './model-labels.ts'

type Route = { agent: Provider; model: string }

// 仅用作工作机 Pi RPC 的模型标识，不将本机目录名、长 ID 或冲突别名带进启动参数。
export function hostedId(agent: Provider, model: string) {
  return 'bridge-' + agent + '/' + createHash('sha256').update(model).digest('hex').slice(0, 32)
}
const plain = (name: string) => name.replace(/^(?:🔗\s*)+/u, '')

// 全部中心服务由同一个 Pi Chat 承载。按本次授权生成反向映射，
// 绝不根据工作机传来的前缀推断应当使用哪个中心服务。
export function piDirectory(windows: Windows) {
  const routes = new Map<string, Route>()
  // 命令行可以写「服务/模型 ID」，不必先查出目录中的摘要标识。只收录本次已授权的模型。
  const names = new Map<string, string>()
  const labels = new Map<string, string>()
  const data: BridgeModel[] = []
  const order: Provider[] = ['pi', ...providerIds.filter((id) => id !== 'pi')]
  const sources = order.flatMap((agent) => {
    const source = windows[agent]
    if (!source) return []
    const rows = agent === 'pi' ? piModels(source) : [...source.data]
    rows.sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    return rows.length ? [{ agent, source, rows }] : []
  })
  // 大目录不能把其它服务的默认模型挤掉。
  let remaining = 2000
  for (const [i, entry] of [...sources].sort((a, b) => a.rows.length - b.rows.length).entries()) {
    entry.rows.length = Math.min(entry.rows.length, Math.ceil(remaining / (sources.length - i)))
    remaining -= entry.rows.length
  }
  for (const { agent, source, rows } of sources) {
    for (const row of rows) {
      const model =
        agent === 'pi' && !row.model.startsWith('bridge-') ? row.model : hostedId(agent, row.model)
      if (routes.has(model)) throw Error('共享模型标识重复。')
      routes.set(model, { agent, model: row.model })
      names.set(agent + '/' + row.model, model)
      const label = plain(row.displayName)
      labels.set(agent + '\n' + row.model, label)
      data.push({
        ...row,
        model,
        displayName: agent === 'pi' ? row.displayName : '🔗 ' + agentNames[agent] + ' · ' + label,
        isDefault: data.length === 0,
        ...(row.isDefault && source.effort && { defaultReasoningEffort: source.effort })
      })
    }
  }
  const catalog: ModelCatalog = { data, model: data[0]?.model ?? '' }
  return {
    catalog,
    // 目录中的标识优先，避免与同名的 Pi 供应商混淆。
    find: (name: string) => (routes.has(name) ? name : names.get(name)),
    resolve: (alias: string) => routes.get(alias),
    label: (agent: Provider, model: string) => labels.get(agent + '\n' + model)
  }
}
