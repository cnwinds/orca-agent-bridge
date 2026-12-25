import type { Provider } from '../protocol.ts'
import { denied } from './access.ts'
import type { CenterClient } from './client.ts'
import type { ModelCatalog } from './models.ts'

export type Windows = Partial<Record<Provider, ModelCatalog>>

// 每条连接只能有一个目录请求。个别服务未登录时不阻断其他已授权服务。
export async function nativeCatalogs(
  center: Pick<CenterClient, 'nativeModels' | 'nativeProviders'>,
  selected: Provider[],
  current: () => boolean
): Promise<Windows> {
  const windows: Windows = {}
  let failure: unknown
  for (const id of selected) {
    if (!current()) throw Error('授权环境已变化，请重新确认。')
    try {
      windows[id] = await center.nativeModels(id)
    } catch (e) {
      failure = e
    }
  }
  const available = Object.keys(windows) as Provider[]
  if (!available.length) {
    if (selected.length === 1 && failure instanceof Error) throw failure
    throw Error('没有可用的中心模型，请检查中心的登录和设备权限。')
  }
  const latest = await center.nativeProviders()
  if (available.some((id) => !latest.includes(id))) throw Error(denied)
  return windows
}
