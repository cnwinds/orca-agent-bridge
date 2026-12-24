import { createHash } from 'node:crypto'
import { agentNames, hosted, providerIds, type HostedAgent } from '../protocol.ts'
import { type BridgeModel, type ModelCatalog } from '../core/models.ts'
import type { ChatProvider } from './combined.ts'
import { windowModels } from './model-labels.ts'

type Windows = Partial<Record<ChatProvider, ModelCatalog>>
type Route = { agent: HostedAgent | 'pi'; model: string }

// 仅用作工作机 Pi RPC 的模型标识，不将本机目录名、长 ID 或冲突别名带进启动参数。
export function hostedId(agent: HostedAgent | 'pi', model: string) {
  return 'bridge-' + agent + '/' + createHash('sha256').update(model).digest('hex').slice(0, 32)
}

// Orca 的 DSH、Kiro 原生窗口会忽略 Command 覆盖。由同一个 Pi Chat 承载这些目录，
// 按本次授权生成反向映射，绝不根据工作机传来的前缀推断应当使用哪个中心服务。
export function piDirectory(windows: Windows) {
  const routes = new Map<string, Route>()
  const data: BridgeModel[] = []
  const sources = (['pi', ...providerIds.filter(hosted)] as const).flatMap((agent) => {
    const source = windows[agent]
    if (!source) return []
    const rows = agent === 'pi' ? windowModels(agent, source) : [...source.data]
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
      const displayName =
        agent === 'pi'
          ? row.displayName
          : '🔗 ' + agentNames[agent] + ' · ' + row.displayName.replace(/^(?:🔗\s*)+/u, '')
      data.push({
        ...row,
        model,
        displayName,
        isDefault: data.length === 0,
        ...(row.isDefault && source.effort && { defaultReasoningEffort: source.effort })
      })
    }
  }
  const catalog: ModelCatalog = { data, model: data[0]?.model ?? '' }
  return { catalog, resolve: (alias: string) => routes.get(alias) }
}
