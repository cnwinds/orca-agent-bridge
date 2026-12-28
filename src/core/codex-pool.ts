import { createHash } from 'node:crypto'
import type { AccountRow } from '../native/orca-accounts.ts'
import type { ModelCatalog } from './models.ts'
import { AccountPool, type Lease } from './account-pool.ts'

export type AccountReader = () => Promise<AccountRow[]>
export type AccountProbe = (row: AccountRow, signal: AbortSignal) => Promise<ModelCatalog>
type Login = Pick<AccountRow, 'email' | 'home'> & { catalog: ModelCatalog }
export type AccountLease = Lease<Login>
const maximumAge = 15 * 60_000
// 系统登录和 Orca 托管登录可能共用同一份额度。仅在中心按身份归组。
export function codexQuotaKey({ email }: Pick<AccountRow, 'email'>) {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex')
}
// 持久化只记录获选登录的标识。重登为不同账号时，即使沿用同一个槽位也需要重新勾选。
function keyOf(row: AccountRow) {
  return createHash('sha256')
    .update(row.id + '\0' + row.email.trim().toLowerCase())
    .digest('hex')
}
function label(row: AccountRow) {
  const [name, domain] = row.email.split('@')
  return (
    (row.id === 'system' ? '系统 · ' : '') +
    name.slice(0, 2) +
    '***' +
    (name.length > 4 ? name.slice(-1) : '') +
    '@' +
    domain
  )
}
function windows(row: AccountRow, now: number) {
  if (
    !Number.isFinite(row.updatedAt) ||
    row.updatedAt > now + 30_000 ||
    now - row.updatedAt > maximumAge
  )
    return {}
  const values = [row.session, row.weekly].filter((v) => v !== undefined)
  if (values.some((v) => !Number.isFinite(v) || v < 0 || v > 100)) return {}
  return {
    ...(row.session !== undefined && { session: row.session }),
    ...(row.weekly !== undefined && { weekly: row.weekly })
  }
}
export class CodexPool extends AccountPool<AccountRow, Login> {
  // 未启用分配时沿用系统登录。系统未登录才使用 Orca 当前的本机登录，不轮选其他账号。
  async defaultLogin(signal: AbortSignal) {
    signal.throwIfAborted()
    const revision = this.revision
    const rows = await this.load(true).catch(() => [])
    signal.throwIfAborted()
    if (this.enabled || this.revision !== revision) throw Error('中心的分配设置已变化，请重新连接。')
    if (rows.some(({ value }) => value.id === 'system')) return
    return rows.find(({ value }) => value.active && value.home)?.value
  }

  constructor(read: AccountReader, probe: AccountProbe, notify: () => void, lifetime: AbortSignal) {
    super(
      {
        name: 'Codex 账号',
        read,
        key: keyOf,
        quotaKey: codexQuotaKey,
        describe: (row, now) => ({
          label: label(row),
          ...windows(row, now),
          ...(row.plan && { plan: row.plan })
        }),
        quota(row, now) {
          const { session, weekly } = windows(row, now)
          return { remaining: Math.min(session ?? weekly ?? 0, weekly ?? session ?? 0), weekly }
        },
        async probe(row, signal) {
          return {
            email: row.email,
            ...(row.home && { home: row.home }),
            catalog: await probe(row, signal)
          }
        }
      },
      notify,
      lifetime
    )
  }
}
