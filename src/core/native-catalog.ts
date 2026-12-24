import { combineModels, type ChatProvider } from '../native/combined.ts'
import type { Action, Provider } from '../protocol.ts'
import type { Conversation } from './client.ts'
import type { ModelCatalog } from './models.ts'
import { denied, extraAgent } from './access.ts'
import { validProviders } from './automatic.ts'

type Request = Extract<Action, { type: 'armNative' }>
type Catalogs = {
  windows?: Partial<Record<ChatProvider, ModelCatalog>>
  catalog: ModelCatalog
  second?: ModelCatalog
  combined?: ReturnType<typeof combineModels>
  providers?: Provider[]
  agy: boolean
  both: boolean
}

// 与 0.8.x 记住的单项授权、固定模型和双入口授权保持兼容。
export async function nativeCatalog(
  session: Conversation,
  request: Request,
  current: () => boolean
): Promise<Catalogs> {
  const { agent, model } = request
  if (request.providers === undefined) {
    const agy = request.agy === true
    const both = request.both === true
    if (both && (!agy || model)) throw Error('同时授权两种服务时，请在各自的原生 Chat 中选择模型。')
    if (agent !== undefined && (!extraAgent(agent) || agy || both)) throw Error('请选择单一智能体。')
    const catalog = await session.nativeModels(agy && !both, agent)
    const second = both && current() ? await session.nativeModels(true) : undefined
    if (model && !catalog.data.some((row) => row.model === model))
      throw Error('当前设备无法使用此前选择的模型。请重新授权并在原生 Chat 中选择模型。')
    return { agy, both, catalog, second }
  }

  if (
    !validProviders(request.providers) ||
    agent !== undefined ||
    request.agy !== undefined ||
    request.both !== undefined ||
    model
  )
    throw Error('请在原生 Chat 中选择已授权的智能体和模型。')
  const selected = [...request.providers]
  const offered = await session.nativeProviders()
  if (selected.some((id) => !offered.includes(id))) throw Error(denied)
  const available: Provider[] = []
  const sources: { provider: ChatProvider; catalog: ModelCatalog }[] = []
  let antigravity: ModelCatalog | undefined
  let failure: unknown
  // 每条连接只能有一个目录请求。个别服务未登录时不阻断其他已授权服务。
  for (const id of selected) {
    if (!current()) throw Error('授权环境已变化，请重新确认。')
    try {
      const catalog = await session.nativeModels(id === 'antigravity', extraAgent(id) ? id : undefined)
      if (id === 'antigravity') antigravity = catalog
      else sources.push({ provider: id, catalog })
      available.push(id)
    } catch (e) {
      failure = e
    }
  }
  if (!available.length) {
    if (selected.length === 1 && failure instanceof Error) throw failure
    throw Error('没有可用的中心模型，请检查中心的登录和设备权限。')
  }
  const latest = await session.nativeProviders()
  if (available.some((id) => !latest.includes(id))) throw Error(denied)
  const combined = sources.length ? combineModels(sources) : undefined
  const catalog = combined?.catalog ?? antigravity
  if (!catalog) throw Error('中心没有可用模型。')
  return {
    windows: Object.fromEntries(sources.map(({ provider, catalog }) => [provider, catalog])),
    providers: available,
    catalog,
    combined,
    agy: !!antigravity,
    both: !!combined && !!antigravity,
    second: combined ? antigravity : undefined
  }
}
