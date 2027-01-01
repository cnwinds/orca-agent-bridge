import { agentNames, type Provider } from '../protocol.ts'
import { Fault, messages } from './diagnostics.ts'
import { denied } from './access.ts'
import type { CenterClient } from './client.ts'
import type { ModelCatalog } from './models.ts'

export type Windows = Partial<Record<Provider, ModelCatalog>>

// 每条连接只能有一个目录请求。个别服务未登录时不阻断其他已授权服务。
export async function nativeCatalogs(
  center: Pick<CenterClient, 'nativeModels' | 'nativeProviders'>,
  selected: Provider[],
  current: () => boolean,
  failures: Partial<Record<Provider, string>> = {}
): Promise<Windows> {
  const windows: Windows = {}
  let failure: unknown
  for (const id of selected) {
    if (!current()) throw Error('授权环境已变化，请重新确认。')
    try {
      windows[id] = await center.nativeModels(id)
    } catch (e) {
      failure = e
      failures[id] =
        e instanceof Fault
          ? e.message
          : e instanceof Error && e.message === denied
            ? denied
            : messages.CATALOG_FAILED
    }
  }
  const available = Object.keys(windows) as Provider[]
  if (!available.length) {
    if (selected.length === 1 && failure instanceof Error) throw failure
    const first = selected.find((id) => failures[id])
    throw Error('没有可用的中心模型。' + (first ? agentNames[first] + '：' + failures[first] : ''))
  }
  const latest = await center.nativeProviders()
  if (available.some((id) => !latest.includes(id))) throw Error(denied)
  return windows
}
