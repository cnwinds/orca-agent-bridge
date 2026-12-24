import { createHash } from 'node:crypto'
import type { AccountRow } from '../native/orca-accounts.ts'
import type { CodexPoolState } from '../protocol.ts'
import { cleanCatalog, type ModelCatalog } from './models.ts'

export type PoolChoice = Pick<CodexPoolState, 'enabled' | 'ids'>
export type AccountReader = () => Promise<AccountRow[]>
export type AccountProbe = (row: AccountRow, signal: AbortSignal) => Promise<ModelCatalog>
export type AccountLease = {
  email: string
  home?: string
  catalog: ModelCatalog
  release(): void
  limited(): void
}
type Entry = AccountRow & { key: string }
type Candidate = { row: Entry; catalog: ModelCatalog }
const changed = '中心的 Codex 账号配置已变化，请重新连接。'
const unavailable = '中心没有可用的 Codex 账号，请检查登录和剩余额度。'
const maximumAge = 15 * 60_000
const cacheTime = 60_000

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
function windows(row: Entry, now: number) {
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
function validIds(ids: unknown): ids is string[] {
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.length <= 32 &&
    ids.every((id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) &&
    new Set(ids).size === ids.length
  )
}

// 每个中心共享同一个调度器。账号资料、用量、登录目录和占用信息不进入工作机协议。
export class CodexPool {
  private choice: PoolChoice = { enabled: false, ids: [] }
  private rows?: Entry[]
  private error = ''
  private loadedAt = 0
  private loading?: Promise<Entry[]>
  private catalogs = new Map<string, { at: number; task: Promise<ModelCatalog> }>()
  private active = new Map<string, number>()
  private limited = new Map<string, number>()
  private read: AccountReader
  private probe: AccountProbe
  private notify: () => void
  private lifetime: AbortSignal
  revision = 0
  constructor(read: AccountReader, probe: AccountProbe, notify: () => void, lifetime: AbortSignal) {
    this.read = read
    this.probe = probe
    this.notify = notify
    this.lifetime = lifetime
  }
  get enabled() {
    return this.choice.enabled
  }
  get preferences(): PoolChoice {
    return { enabled: this.enabled, ids: [...this.choice.ids] }
  }
  configure(value?: PoolChoice) {
    // 损坏的已启用名单不能退回未授权的系统登录。
    this.choice =
      !value || value.enabled === false
        ? { enabled: false, ids: [] }
        : { enabled: true, ids: validIds(value.ids) ? [...value.ids] : [] }
    this.revision++
    this.catalogs.clear()
  }
  snapshot(): CodexPoolState {
    const now = Date.now()
    return {
      ...this.preferences,
      ...(this.error && { error: this.error }),
      ...(this.rows && {
        accounts: this.rows.map((r) => ({
          id: r.key,
          label: label(r),
          busy: this.active.get(r.key) ?? 0,
          ...((this.limited.get(r.key) ?? 0) > now ? { limited: true } : windows(r, now)),
          ...(r.plan && { plan: r.plan })
        }))
      })
    }
  }
  private load(force: boolean): Promise<Entry[]> {
    if (this.loading) return this.loading
    if (!force && this.rows && !this.error && Date.now() - this.loadedAt < 20_000)
      return Promise.resolve(this.rows)
    this.loading = Promise.resolve()
      .then(() => this.read())
      .then((values) => {
        this.lifetime.throwIfAborted()
        const rows = values.map((row) => ({ ...row, key: keyOf(row) }))
        if (new Set(rows.map((r) => r.key)).size !== rows.length) throw Error()
        this.rows = rows
        this.error = ''
        this.loadedAt = Date.now()
        return rows
      })
      .catch(() => {
        this.rows = undefined
        this.error = '无法读取本机 Codex 账号，请检查 Orca 登录后刷新。'
        throw Error(this.error)
      })
      .finally(() => {
        this.loading = undefined
        this.notify()
      })
    return this.loading
  }
  async refresh() {
    try {
      await this.load(true)
    } catch {
      /* 错误仅在本机账号设置内展示。 */
    }
  }
  async validate(enabled: boolean, ids: string[]): Promise<PoolChoice> {
    if (typeof enabled !== 'boolean' || !Array.isArray(ids)) throw Error('账号选择无效。')
    if (!enabled) return { enabled: false, ids: [] }
    if (!validIds(ids)) throw Error('请选择 1 至 32 个账号。')
    const rows = await this.load(true)
    if (!ids.every((id) => rows.some((r) => r.key === id)))
      throw Error('登录已变化，请刷新并重新选择账号。')
    return { enabled, ids: [...ids] }
  }
  private models(row: Entry) {
    const old = this.catalogs.get(row.key)
    if (old && Date.now() - old.at < cacheTime) return old.task
    // 同一账号的并发请求共用目录。单台工作机断开不取消其他设备的查询。
    const task = this.probe(row, this.lifetime)
    this.catalogs.set(row.key, { at: Date.now(), task })
    void task.catch(() => {
      if (this.catalogs.get(row.key)?.task === task) this.catalogs.delete(row.key)
    })
    return task
  }
  private remaining(r: Entry, now: number) {
    if ((this.limited.get(r.key) ?? 0) > now) return 0
    const { session, weekly } = windows(r, now)
    if (session === undefined && weekly === undefined) return 0
    return Math.min(session ?? 100, weekly ?? 100)
  }
  private async candidates(signal: AbortSignal, fresh: boolean): Promise<Candidate[]> {
    const choice = this.choice
    const check = () => {
      signal.throwIfAborted()
      this.lifetime.throwIfAborted()
      if (choice !== this.choice || !this.enabled) throw Error(changed)
    }
    check()
    const rows = await this.load(fresh)
    check()
    const available = rows.filter((r) => choice.ids.includes(r.key) && this.remaining(r, Date.now()) > 0)
    const results: Candidate[] = []
    let next = 0
    // 限制并行的本机 CLI 数量，单一登录失效不影响其他账号。
    const worker = async () => {
      while (next < available.length) {
        check()
        const row = available[next++]
        try {
          results.push({ row, catalog: await this.models(row) })
        } catch {
          /* 目录不可用 */
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, available.length) }, worker))
    check()
    if (!results.length) throw Error(unavailable)
    return results
  }
  private rank(list: Candidate[]) {
    const now = Date.now()
    const score = (row: Entry) => this.remaining(row, now) / (1 + (this.active.get(row.key) ?? 0))
    return list
      .filter(({ row }) => score(row) > 0)
      .sort(
        (a, b) =>
          score(b.row) - score(a.row) ||
          (b.row.weekly ?? 100) - (a.row.weekly ?? 100) ||
          this.choice.ids.indexOf(a.row.key) - this.choice.ids.indexOf(b.row.key)
      )
  }
  async catalog(signal: AbortSignal) {
    const rev = this.revision
    const list = this.rank(await this.candidates(signal, false))
    if (rev !== this.revision) throw Error(changed)
    if (!list.length) throw Error(unavailable)
    const { model, effort } = list[0].catalog
    return cleanCatalog({ data: list.flatMap((item) => item.catalog.data), model, effort })
  }
  async acquire(model: string, signal: AbortSignal): Promise<AccountLease> {
    const rev = this.revision
    const list = await this.candidates(signal, true)
    signal.throwIfAborted()
    if (rev !== this.revision) throw Error(changed)
    // 排序与占位之间没有 await，确保同时发起的会话能看到彼此的占用。
    const selected = this.rank(list).find(
      ({ catalog }) => !model || catalog.data.some((r) => r.model === model)
    )
    if (!selected) throw Error('当前没有可用的 Codex 账号支持该模型，请换模型或检查中心额度。')
    const { row, catalog } = selected
    const key = row.key
    this.active.set(key, (this.active.get(key) ?? 0) + 1)
    this.notify()
    let open = true
    return {
      email: row.email,
      ...(row.home && { home: row.home }),
      catalog,
      release: () => {
        if (!open) return
        open = false
        const n = (this.active.get(key) ?? 1) - 1
        if (n > 0) this.active.set(key, n)
        else this.active.delete(key)
        this.notify()
      },
      limited: () => {
        if (!open) return
        this.limited.set(key, Date.now() + 5 * 60_000)
        this.loadedAt = 0
        this.notify()
      }
    }
  }
}
