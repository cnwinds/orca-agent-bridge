import { createHash } from 'node:crypto'
import { agentNames, providerIds, type Provider } from '../protocol.ts'
import { supportsEffort, type BridgeModel, type ModelCatalog } from '../core/models.ts'
import type { Windows } from '../core/native-catalog.ts'
import { piModels } from './model-labels.ts'
import type { Route } from './types.ts'

// Pi Chat 的推理强度固定为这七档。各服务的名称不完全相同，取含义一致的一项。
export const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const synonyms: Record<string, string[]> = { off: ['off', 'none'], max: ['max', 'ultra'] }
export const effortFor = (row: BridgeModel, level: unknown) =>
  typeof level === 'string' && levels.includes(level)
    ? (synonyms[level] ?? [level]).find((effort) => supportsEffort(row, effort))
    : undefined
export const levelOf = (row: BridgeModel, effort?: string) =>
  effort ? levels.find((level) => effortFor(row, level) === effort) : undefined
// 模型没有可调的档位。Orca 仍会带上之前保存的档位，与 Pi 一样忽略，不能因此拒绝消息。
export const adjustable = (row: BridgeModel) => levels.some((level) => effortFor(row, level))
export const ignoresLevel = (row: BridgeModel, level: unknown) =>
  typeof level === 'string' && levels.includes(level) && !adjustable(row)

type Entry = BridgeModel & { fixed?: string }
// 七档放不下的强度（如 Ultra、Persistent）各自成为一个模型条目，选中即固定使用。
function split(row: BridgeModel): Entry[] {
  const efforts = row.supportedReasoningEfforts
  const extra = efforts.filter(({ reasoningEffort }) => !levelOf(row, reasoningEffort))
  if (!extra.length || extra.length === efforts.length) return [row]
  const base: BridgeModel = {
    ...row,
    supportedReasoningEfforts: efforts.filter((effort) => !extra.includes(effort))
  }
  if (!supportsEffort(base, base.defaultReasoningEffort))
    base.defaultReasoningEffort = [...levels]
      .reverse()
      .map((level) => effortFor(base, level))
      .find(Boolean)
  return [
    base,
    ...extra.map(({ reasoningEffort: fixed }) => ({
      model: row.model,
      displayName: row.displayName + ' · ' + fixed[0].toUpperCase() + fixed.slice(1),
      isDefault: false,
      supportedReasoningEfforts: [],
      ...(row.images && { images: true }),
      fixed
    }))
  ]
}

// 仅用作工作机 Pi RPC 的模型标识，不将本机目录名、长 ID 或冲突别名带进启动参数。
export function hostedId(agent: Provider, model: string) {
  return 'bridge-' + agent + '/' + createHash('sha256').update(model).digest('hex').slice(0, 32)
}
const plain = (name: string) => name.replace(/^(?:🔗\s*)+/u, '')

// 全部中心服务由同一个 Pi Chat 承载。按本次授权生成反向映射，
// 绝不根据工作机传来的前缀推断应当使用哪个中心服务。
// 旧版中心不能处理 Ultra 分派的子任务，variants 为假时不列出这类条目。
export function piDirectory(windows: Windows, variants = false) {
  const routes = new Map<string, Route>()
  // 命令行可以写「服务/模型 ID」，不必先查出目录中的摘要标识。只收录本次已授权的模型。
  const names = new Map<string, string>()
  const labels = new Map<string, string>()
  const data: BridgeModel[] = []
  const order: Provider[] = ['pi', ...providerIds.filter((id) => id !== 'pi')]
  const sources = order.flatMap((agent) => {
    const source = windows[agent]
    if (!source) return []
    const listed = (agent === 'pi' ? piModels(source) : source.data).map((row) =>
      row.isDefault && source.effort ? { ...row, defaultReasoningEffort: source.effort } : row
    )
    listed.sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    const rows: Entry[] = variants ? listed.flatMap(split) : listed
    return rows.length ? [{ agent, rows }] : []
  })
  // 大目录不能把其它服务的默认模型挤掉。
  let remaining = 2000
  for (const [i, entry] of [...sources].sort((a, b) => a.rows.length - b.rows.length).entries()) {
    entry.rows.length = Math.min(entry.rows.length, Math.ceil(remaining / (sources.length - i)))
    remaining -= entry.rows.length
  }
  for (const { agent, rows } of sources) {
    for (const { fixed, ...row } of rows) {
      const model =
        agent === 'pi' && !fixed && !row.model.startsWith('bridge-')
          ? row.model
          : hostedId(agent, row.model + (fixed ? '\n' + fixed : ''))
      if (routes.has(model)) throw Error('共享模型标识重复。')
      routes.set(model, { agent, model: row.model, ...(fixed && { effort: fixed }) })
      const name = agent + '/' + row.model + (fixed ? ':' + fixed : '')
      if (!names.has(name)) names.set(name, model)
      const label = plain(row.displayName)
      if (!fixed) labels.set(agent + '\n' + row.model, label)
      data.push({
        ...row,
        model,
        displayName: agent === 'pi' ? row.displayName : '🔗 ' + agentNames[agent] + ' · ' + label,
        isDefault: data.length === 0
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

export type CenterCatalog = {
  source: string
  name: string
  windows: Windows
  chat: boolean
}

// 名称可编辑，路由只依赖本次配对和已核准的目录。同名短写不能任选一个中心。
export function combinedDirectory(centers: CenterCatalog[]): ReturnType<typeof piDirectory> {
  const routes = new Map<string, Route>()
  const data: BridgeModel[] = []
  const sources = centers.map(({ source, name, windows, chat }) => {
    const directory = piDirectory(windows, chat)
    const aliases = new Map<string, string>()
    return { source, name, chat, directory, aliases, rows: directory.catalog.data }
  })
  let budget = 2000
  for (const [i, source] of [...sources].sort((a, b) => a.rows.length - b.rows.length).entries()) {
    source.rows.length = Math.min(source.rows.length, Math.ceil(budget / (sources.length - i)))
    budget -= source.rows.length
  }
  for (const { source, name, chat, directory, aliases, rows } of sources) {
    for (const row of rows) {
      const route = directory.resolve(row.model)!
      const key = hostedId(route.agent, source + '\n' + row.model)
      const model = key.replace('/', '/' + source + '.')
      if (routes.has(model)) throw Error('共享模型标识重复。')
      routes.set(model, { ...route, source, extended: chat })
      aliases.set(row.model, model)
      data.push({
        ...row,
        model,
        displayName: '🔗 ' + name + ' · ' + plain(row.displayName),
        isDefault: !data.length,
        images: chat && row.images
      })
    }
  }
  return {
    catalog: { data, model: data[0]?.model ?? '' },
    find: (name) => {
      if (routes.has(name)) return name
      const matches = sources.flatMap(({ directory, aliases }) => {
        const key = aliases.get(directory.find(name) ?? '')
        return key ? [key] : []
      })
      return matches.length === 1 ? matches[0] : undefined
    },
    resolve: (alias) => routes.get(alias),
    label: (agent, model) =>
      sources.length === 1 ? sources[0].directory.label(agent, model) : undefined
  }
}
