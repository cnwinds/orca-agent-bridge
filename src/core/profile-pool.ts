import { createHash } from 'node:crypto'
import { AgentError, type Profile, type TextAgent } from '../agents/types.ts'
import type { ProfileAgent } from '../protocol.ts'
import { AccountPool, type Lease } from './account-pool.ts'
import { catalogCode, fault } from './diagnostics.ts'
import type { ModelCatalog } from './models.ts'

type Route = { adapter: TextAgent; catalog: ModelCatalog }
export type ProfileLease = Lease<Route>
export type ProfileReader = () => Profile[]

// 只枚举本机配置。勾选前不执行脚本或启动 Pi。目录缓存与适配器成对保留，
// 以便 Cursor 用同一条命令列出模型、解析强度并处理同一会话的所有轮次。
export class ProfilePool extends AccountPool<Profile, Route> {
  constructor(agent: ProfileAgent, read: ProfileReader, notify: () => void, lifetime: AbortSignal) {
    super(
      {
        readFailure: () => fault('PROFILE_READ_FAILED'),
        read,
        key: (row) =>
          createHash('sha256')
            .update(agent + '\0' + row.id)
            .digest('hex'),
        describe: (row) => ({ label: row.label }),
        async probe({ adapter }, signal) {
          if (adapter.id !== agent) throw fault('PROFILE_CHANGED')
          try {
            const catalog = await adapter.models(signal)
            return { adapter, catalog }
          } catch (error) {
            if (error instanceof AgentError && catalogCode(error.diagnostic))
              throw fault(error.diagnostic)
            throw error
          }
        }
      },
      notify,
      lifetime
    )
  }
}
