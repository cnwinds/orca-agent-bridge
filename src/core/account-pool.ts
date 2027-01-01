import type { PoolState } from '../protocol.ts'
import { Fault, fault } from './diagnostics.ts'
import { cleanCatalog, type BridgeModel, type ModelCatalog } from './models.ts'

export type PoolChoice = Pick<PoolState, 'enabled' | 'ids'>
type Bound = { catalog: ModelCatalog }
export type Lease<B extends Bound> = B & {
  release(): void
  limited(): void
}
type Entry<R> = { value: R; key: string }
type Candidate<R, B> = { row: Entry<R>; bound: B }
type Details = Omit<NonNullable<PoolState['accounts']>[number], 'busy' | 'id'>
type Source<R, B> = {
  readFailure(error: unknown): Fault
  read(): R[] | Promise<R[]>
  key(row: R): string
  quotaKey?(row: R): string
  describe(row: R, now: number): Details
  probe(row: R, signal: AbortSignal): Promise<B>
  // 只有提供可信用量的服务按额度计权。其他服务在相同占用时轮转。
  quota?(row: R, now: number): { remaining?: number; weekly?: number }
}
const cacheTime = 60_000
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
export class AccountPool<R, B extends Bound> {
  private source: Source<R, B>
  private probing = new AbortController()
  private failed = new Set<string>()
  private last = new Map<string, number>()
  private sequence = 0
  private choice: PoolChoice = { enabled: false, ids: [] }
  private rows?: Entry<R>[]
  private error = ''
  private loadedAt = 0
  private loading?: Promise<Entry<R>[]>
  private catalogs = new Map<string, { at: number; task: Promise<B> }>()
  private active = new Map<string, number>()
  private limited = new Map<string, number>()
  private notify: () => void
  private lifetime: AbortSignal
  revision = 0
  constructor(source: Source<R, B>, notify: () => void, lifetime: AbortSignal) {
    this.source = source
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
    // 取消尚未结束的目录探测，已建立的会话使用独立的取消信号。
    this.probing.abort()
    this.probing = new AbortController()
    this.failed.clear()
    this.catalogs.clear()
    this.last.clear()
  }
  snapshot(): PoolState {
    const now = Date.now()
    return {
      ...this.preferences,
      ...(this.error && { error: this.error }),
      ...(this.rows && {
        accounts: this.rows.map((r) => ({
          id: r.key,
          ...this.source.describe(r.value, now),
          busy: this.active.get(r.key) ?? 0,
          ...(this.failed.has(r.key) && { unavailable: true }),
          ...((this.limited.get(this.quotaKey(r)) ?? 0) > now && { limited: true })
        }))
      })
    }
  }
  protected load(force: boolean): Promise<Entry<R>[]> {
    if (this.loading) return this.loading
    if (!force && this.rows && !this.error && Date.now() - this.loadedAt < 20_000)
      return Promise.resolve(this.rows)
    this.loading = Promise.resolve()
      .then(() => this.source.read())
      .then((values) => {
        this.lifetime.throwIfAborted()
        const rows = values.map((value) => ({ value, key: this.source.key(value) }))
        if (new Set(rows.map((r) => r.key)).size !== rows.length) throw Error()
        this.rows = rows
        this.error = ''
        this.loadedAt = Date.now()
        return rows
      })
      .catch((error) => {
        this.rows = undefined
        const failure = this.source.readFailure(error)
        this.error = failure.message
        throw failure
      })
      .finally(() => {
        this.loading = undefined
        this.notify()
      })
    return this.loading
  }
  async refresh() {
    this.catalogs.clear()
    await this.load(true)
  }
  // 后台发现不阻断启动。用户主动刷新时由控制器记录失败。
  async discover() {
    try {
      await this.load(true)
    } catch {
      /* 错误仅在本机账号设置内展示。 */
    }
  }
  async validate(enabled: boolean, ids: string[]): Promise<PoolChoice> {
    if (typeof enabled !== 'boolean' || !Array.isArray(ids)) throw Error('选择无效。')
    if (!enabled) return { enabled: false, ids: [] }
    if (!validIds(ids)) throw Error('请选择 1 至 32 项。')
    const rows = await this.load(true)
    if (!ids.every((id) => rows.some((r) => r.key === id)))
      throw Error('配置或登录已变化，请刷新后重新选择。')
    return { enabled, ids: [...ids] }
  }
  private models(row: Entry<R>) {
    const old = this.catalogs.get(row.key)
    if (old && Date.now() - old.at < cacheTime) return old.task
    // 同一账号的并发请求共用目录。单台工作机断开不取消其他设备的查询。
    const signal = AbortSignal.any([this.lifetime, this.probing.signal])
    const task = this.source.probe(row.value, signal)
    this.catalogs.set(row.key, { at: Date.now(), task })
    void task.then(
      () => {
        if (this.catalogs.get(row.key)?.task === task && this.failed.delete(row.key)) this.notify()
      },
      () => {
        if (this.catalogs.get(row.key)?.task !== task) return
        this.catalogs.delete(row.key)
        this.failed.add(row.key)
        this.notify()
      }
    )
    return task
  }
  private quotaKey(row: Entry<R>) {
    return this.source.quotaKey?.(row.value) ?? row.key
  }
  private remaining(row: Entry<R>, now: number) {
    if ((this.limited.get(this.quotaKey(row)) ?? 0) > now) return 0
    return this.source.quota ? (this.source.quota(row.value, now).remaining ?? 0) : 1
  }
  private noQuota(rows: Entry<R>[]) {
    const now = Date.now()
    // 缺失、过期的快照不代表额度已耗尽，也不能用于分配。
    const unknown = rows.some(
      (r) =>
        (this.limited.get(this.quotaKey(r)) ?? 0) <= now &&
        this.source.quota?.(r.value, now).remaining === undefined
    )
    return fault(unknown ? 'QUOTA_UNKNOWN' : 'POOL_EXHAUSTED')
  }
  private async candidates(signal: AbortSignal, fresh: boolean): Promise<Candidate<R, B>[]> {
    const choice = this.choice
    const check = () => {
      signal.throwIfAborted()
      this.lifetime.throwIfAborted()
      if (choice !== this.choice || !this.enabled) throw fault('POOL_CHANGED')
    }
    check()
    const rows = await this.load(fresh)
    check()
    const chosen = rows.filter((r) => choice.ids.includes(r.key))
    if (!chosen.length) throw fault('POOL_EMPTY')
    const available = chosen.filter((r) => this.remaining(r, Date.now()) > 0)
    if (!available.length) throw this.noQuota(chosen)
    const results: Candidate<R, B>[] = []
    const failures: unknown[] = []
    let next = 0
    // 限制并行的本机 CLI 数量，单一登录失效不影响其他账号。
    const worker = async () => {
      while (next < available.length) {
        check()
        const row = available[next++]
        try {
          results.push({ row, bound: await this.models(row) })
        } catch (e) {
          failures.push(e)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, available.length) }, worker))
    check()
    if (!results.length) {
      const first = failures[0]
      if (first instanceof Fault && failures.every((e) => e instanceof Fault && e.code === first.code))
        throw first
      throw fault('POOL_CATALOG_FAILED')
    }
    return results
  }
  private rank(list: Candidate<R, B>[]) {
    const now = Date.now()
    const score = (row: Entry<R>) => this.remaining(row, now) / (1 + (this.active.get(row.key) ?? 0))
    const tie = (row: Entry<R>) =>
      this.source.quota
        ? -(this.source.quota(row.value, now).weekly ?? 100)
        : (this.last.get(row.key) ?? 0)
    return list
      .filter(({ row }) => score(row) > 0)
      .sort(
        (a, b) =>
          score(b.row) - score(a.row) ||
          tie(a.row) - tie(b.row) ||
          this.choice.ids.indexOf(a.row.key) - this.choice.ids.indexOf(b.row.key)
      )
  }
  async catalog(signal: AbortSignal) {
    const rev = this.revision
    const candidates = await this.candidates(signal, false)
    if (rev !== this.revision) throw fault('POOL_CHANGED')
    const list = this.rank(candidates)
    if (!list.length) throw this.noQuota(candidates.map(({ row }) => row))
    const { model, effort } = list[0].bound.catalog
    // 同名模型只占一个名额，避免多个相似目录耗尽原生窗口的 2000 项上限。
    const models = new Map<string, BridgeModel>()
    for (const { bound } of list) {
      for (const item of bound.catalog.data) {
        if (!models.has(item.model)) models.set(item.model, item)
      }
    }
    const catalog = cleanCatalog({ data: [...models.values()], model, effort })
    const modes = new Set(list.map(({ bound }) => bound.catalog.toolMode))
    if (modes.size > 1) catalog.toolMode = 'mixed'
    else if (list[0].bound.catalog.toolMode) catalog.toolMode = list[0].bound.catalog.toolMode
    return catalog
  }
  async acquire(
    model: string,
    signal: AbortSignal,
    eligible?: (row: R) => boolean,
    prefer?: (row: R) => boolean
  ): Promise<Lease<B>> {
    const rev = this.revision
    const list = await this.candidates(signal, true)
    signal.throwIfAborted()
    if (rev !== this.revision) throw fault('POOL_CHANGED')
    // 排序与占位之间没有 await，确保同时发起的会话能看到彼此的占用。
    const ranked = this.rank(list)
    if (!ranked.length) throw this.noQuota(list.map(({ row }) => row))
    const matching = ranked.filter(
      ({ bound }) => !model || bound.catalog.data.some((r) => r.model === model)
    )
    if (!matching.length) throw fault('MODEL_UNAVAILABLE')
    const available = eligible ? matching.filter(({ row }) => eligible(row.value)) : matching
    const selected = (prefer && available.find(({ row }) => prefer(row.value))) || available[0]
    if (!selected) throw fault('POLICY_LIMIT')
    const { key } = selected.row
    const quotaKey = this.quotaKey(selected.row)
    if (!this.source.quota) this.last.set(key, ++this.sequence)
    this.active.set(key, (this.active.get(key) ?? 0) + 1)
    this.notify()
    let open = true
    return {
      ...selected.bound,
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
        this.limited.set(quotaKey, Date.now() + 5 * 60_000)
        this.loadedAt = 0
        this.notify()
      }
    }
  }
}
