import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import type { Action, CliId, CliItem, State } from '../protocol.ts'
import { pluginVersion } from '../core/version.ts'
import { CodexLoginRequired } from '../core/codex.ts'
import { prepareRuntime, runtimeDirectory } from '../core/runtime.ts'
import { RuntimeError, systemCode, type RuntimeDetails } from '../core/runtime-io.ts'
import { probeError } from '../core/runtime-diagnostic.ts'
import { Fault } from '../core/diagnostics.ts'
import { newer } from '../update/release.ts'
import { versions } from './versions.ts'
import { selectedCli, stageCli, useCli, type Executable } from './active.ts'
import { codexLoginHint, external, localCli, logins, managedCli, probe } from './probe.ts'
import { installRelease } from './packages.ts'
import type { CliRelease } from './feed.ts'
import { parseCatalog, fetchFeed, chooseRelease } from './catalog.ts'

type CliAction = Extract<Action, { type: 'cliAction' | 'cliPolicy' | 'cliRefresh' }>
type Saved = {
  bridge: string
  sequence: number
  feeds: string[]
  items: Partial<Record<CliId, Pick<CliItem, 'current' | 'previous' | 'policy'>>>
}
export type Environment = {
  load: () => Promise<unknown>
  save: (s: Saved) => Promise<void>
  notify: () => void
  failed?: (item: CliItem, details: RuntimeDetails) => void
  busy: () => boolean
  root?: string
  // 仅测试夹具注入，Worker 从不接受面板或网络指定的密钥与程序。
  key?: string
  fetch?: typeof fetchFeed
  acquire?: (r: CliRelease, signal: AbortSignal) => Promise<Executable>
}
const ids = Object.keys(versions) as CliId[]
const day = 24 * 3600 * 1000
const resumed = Symbol('session resumed')
function savedItem({ policy, current, previous }: CliItem) {
  return { policy, ...(current && { current }), ...(previous && { previous }) }
}
function message(e: unknown, fallback = '运行环境检查未完成，请查看本机诊断日志。') {
  if (e instanceof RuntimeError || e instanceof Fault) return e.message
  const code = systemCode(e)
  if (code) return fallback + '（' + code + '）'
  return e instanceof Error &&
    !('code' in e) &&
    /^[\u4e00-\u9fffA-Za-z0-9 .，、。()：-]{1,180}$/.test(e.message) &&
    /[\u4e00-\u9fff]/.test(e.message)
    ? e.message
    : fallback
}

export class CliManager {
  readonly view: NonNullable<State['cli']> = {
    items: ids.map((id) => ({
      id,
      status: 'idle',
      version: versions[id],
      policy: 'stable',
      manual: !!external[id],
      message: external[id] ?? '使用时自动准备。',
      ...(logins[id] && { login: logins[id] })
    })),
    message: '',
    checking: false
  }
  private env: Environment
  private jobs = new Map<CliId, { abort: AbortController; done: Promise<void>; recheck?: boolean }>()
  private stopped = new AbortController()
  private sequence = 0
  private feeds: string[] = []
  private next: CliRelease[] = []
  private expires = new WeakMap<CliRelease, number>()
  private history: CliRelease[] = []
  private saved = Promise.resolve()
  private timer?: ReturnType<typeof setTimeout>
  private initialized = false
  constructor(env: Environment) {
    this.env = env
  }
  private item(id: CliId) {
    const row = this.view.items.find((r) => r.id === id)
    if (!row) throw Error('未知运行环境。')
    return row
  }
  private notify() {
    if (!this.stopped.signal.aborted) this.env.notify()
  }
  private persist(
    update?: CliItem,
    catalog?: { sequence: number; feeds: string[] },
    activate?: () => void
  ) {
    // 写入按顺序合并已成功的状态。其他服务正在安装或保存的版本不能混入本次快照。
    const write = this.saved.then(async () => {
      const state: Saved = {
        bridge: pluginVersion,
        sequence: catalog?.sequence ?? this.sequence,
        feeds: catalog?.feeds ?? [...this.feeds],
        items: {}
      }
      for (const row of this.view.items) {
        if (!row.manual) state.items[row.id] = savedItem(update?.id === row.id ? update : row)
      }
      try {
        await this.env.save(state)
      } catch (e) {
        const save = probeError('save', 'failed', { systemCode: systemCode(e) }, '运行环境')
        if (save.details.systemCode) throw save
        throw new RuntimeError(message(e, save.message), save.details)
      }
      if (update && activate) {
        // 存储期间可能取消、重新开始会话或替换文件。保持回退写入和启用在同一串行队列中。
        try {
          activate()
        } catch (error) {
          await this.env.save({
            ...state,
            items: { ...state.items, [update.id]: savedItem(this.item(update.id)) }
          })
          throw error
        }
      }
      if (catalog) {
        this.feeds = catalog.feeds
        this.sequence = catalog.sequence
        this.indexFeeds()
      }
      if (update) Object.assign(this.item(update.id), update)
    })
    this.saved = write.catch(() => {})
    return write
  }
  // 旧清单只保留当前和上一个版本的验签依据。过期后仅能复核本地副本。
  private indexFeeds() {
    this.history = []
    this.next = []
    for (const raw of this.feeds) {
      const parsed = parseCatalog(raw, 0, this.env.key, 0)
      for (const r of parsed.releases) this.expires.set(r, parsed.expires)
      this.history.push(...parsed.releases)
      if (parsed.sequence === this.sequence) this.next = parsed.releases
    }
  }
  private retain(raw: string) {
    const needed = new Set<string>()
    for (const { id, current, previous, version } of this.view.items) {
      for (const v of [current, previous, this.jobs.has(id) ? version : undefined])
        if (v && v !== versions[id]) needed.add(id + '@' + v)
    }
    const feeds = [raw, ...this.feeds].filter((text, index) => {
      const parsed = parseCatalog(text, 0, this.env.key, 0)
      let keep = index === 0
      for (const r of parsed.releases) if (needed.delete(r.id + '@' + r.version)) keep = true
      return keep
    })
    if (Buffer.byteLength(JSON.stringify(feeds)) > 3 * 1024 * 1024)
      throw Error('兼容清单缓存过大，保留原有版本。')
    return feeds
  }
  async init() {
    const s = (await this.env.load().catch(() => {
      this.view.message = '未能读取运行环境设置，请核对本机存储。'
      return undefined
    })) as Partial<Saved> | undefined
    if (s?.bridge === pluginVersion) {
      if (Number.isSafeInteger(s.sequence) && s.sequence! >= 0) this.sequence = s.sequence!
      if (Array.isArray(s.feeds))
        for (const raw of s.feeds.slice(0, 16)) {
          try {
            const parsed = parseCatalog(raw, 0, this.env.key, 0)
            if (parsed.sequence > this.sequence) continue
            this.feeds.push(raw)
            if (parsed.sequence === this.sequence && parsed.expires <= Date.now())
              this.view.message = '兼容清单过期，仅复核已有版本。'
          } catch {
            this.view.message = '本地兼容清单过期或无效，已保留内置版本。'
          }
        }
    }
    this.indexFeeds()
    for (const row of this.view.items) {
      if (row.manual) continue
      const old = s?.items?.[row.id]
      if (old?.policy === 'pinned' || old?.policy === 'beta') row.policy = old.policy
      if (old?.current && chooseRelease(row, this.history, old.current)) row.current = old.current
      if (old?.previous && chooseRelease(row, this.history, old.previous)) row.previous = old.previous
      row.version = this.target(row)?.version ?? row.version
    }
    this.initialized = true
    for (const row of this.view.items) if (row.current) void this.ensure(row.id).catch(() => {})
    this.schedule(60000)
  }
  private schedule(ms: number) {
    if (this.stopped.signal.aborted) return
    this.timer = setTimeout(() => {
      if (this.view.items.some((r) => r.current && r.policy !== 'pinned')) void this.refresh()
      this.schedule(day)
    }, ms)
    this.timer.unref?.()
  }
  private target(item: CliItem) {
    const release = chooseRelease(
      item,
      this.next.filter((r) => (this.expires.get(r) ?? 0) > Date.now())
    )
    if (item.current && (!release || newer(item.current, release.version))) {
      const old = chooseRelease(item, this.history, item.current)
      if (old && (old.channel === 'stable' || item.policy !== 'stable')) return old
    }
    return release
  }
  private updateTarget(row: CliItem, attempted?: string) {
    if (row.manual || row.policy === 'pinned') return
    const job = this.jobs.get(row.id)
    if (job) {
      // 保留本次安装目标及其验签依据。收尾时按最新清单复核一次。
      job.recheck = true
      return
    }
    const target = this.target(row)
    if (!target || target.version === attempted) return
    row.version = target.version
    if (row.current && newer(row.version, row.current)) void this.ensure(row.id, true).catch(() => {})
  }
  async refresh() {
    if (this.view.checking || this.stopped.signal.aborted) return
    this.view.checking = true
    this.notify()
    try {
      const raw = await (this.env.fetch ?? fetchFeed)(this.stopped.signal)
      this.stopped.signal.throwIfAborted()
      const feed = parseCatalog(raw, this.sequence, this.env.key)
      if (feed.sequence === this.sequence && this.feeds[0] && this.feeds[0].trimEnd() !== raw.trimEnd())
        throw Error('同一序号的清单发生变化。')
      await this.persist(undefined, { sequence: feed.sequence, feeds: this.retain(raw) })
      this.view.message = '已核验兼容清单，序号 ' + feed.sequence + '。'
      for (const row of this.view.items) this.updateTarget(row)
    } catch (e) {
      this.view.message = message(e, '兼容清单检查未完成，保留原有版本。')
    } finally {
      this.view.checking = false
      this.notify()
    }
  }
  async act(action: CliAction) {
    if (action.type === 'cliRefresh') {
      void this.refresh()
      return
    }
    const row = this.item(action.id)
    if (action.type === 'cliPolicy') {
      if (row.manual || this.jobs.has(row.id) || !['stable', 'pinned', 'beta'].includes(action.policy))
        throw Error('暂时无法改变更新策略。')
      const changed = { ...row, policy: action.policy }
      if (action.policy === 'pinned' && !row.current) changed.version = versions[row.id]
      changed.version = this.target(changed)?.version ?? versions[row.id]
      await this.persist(changed)
      if (row.current && row.current !== row.version) void this.ensure(row.id, true).catch(() => {})
    } else if (action.op === 'cancel') this.jobs.get(row.id)?.abort.abort()
    else if (action.op === 'login') {
      const current = selectedCli(row.id)
      const guide =
        current?.source === 'managed'
          ? loginCommand(row.id, current)
          : (logins[row.id] ?? '此程序无需登录。')
      // 登录指引不能替换上一次安装失败的原因。
      if (row.status === 'error') row.loginHelp = guide
      else row.message = guide
    } else if (action.op === 'rollback') {
      if (!row.previous || this.jobs.has(row.id)) throw Error('暂无可回滚的版本。')
      void this.ensure(row.id, true, row.previous).catch(() => {})
    } else if (action.op === 'check' || action.op === 'prepare')
      void this.ensure(row.id, true).catch(() => {})
    else throw Error('运行环境操作无效。')
    this.notify()
  }
  available(id: CliId) {
    const row = this.item(id)
    if (row.manual) return row.status === 'ready' || row.status === 'login'
    try {
      return !!row.current && !!selectedCli(id)
    } catch {
      return false
    }
  }
  catalogResult(id: string, failure?: unknown) {
    const row = this.view.items.find((r) => r.id === id)
    if (!row || !['ready', 'login'].includes(row.status)) return
    // “检查登录”、版本不符、设备未授权、模型为空都不等同于确认需要登录。
    const needsLogin =
      failure instanceof CodexLoginRequired ||
      (failure instanceof Fault && failure.code === 'AUTH_FAILED')
    if (needsLogin) {
      row.status = 'login'
      row.message = '请先在中心机完成登录，再次读取模型。'
    } else if (row.status === 'login') {
      row.status = 'ready'
      row.message = failure ? '启动自检通过。请重新读取模型。' : '已成功读取模型。'
    }
  }
  ensure(id: CliId, force = false, rollback?: string): Promise<void> {
    if (this.stopped.signal.aborted) return Promise.reject(Error('插件已停止。'))
    const item = this.item(id)
    const current = this.jobs.get(id)
    if (!force && this.available(id)) return Promise.resolve()
    if (current) return current.done
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, this.stopped.signal])
    const done = Promise.resolve().then(() => this.run(item, signal, rollback))
    this.jobs.set(id, { abort, done })
    return done
  }
  private async acquire(r: CliRelease, item: CliItem, signal: AbortSignal): Promise<Executable> {
    if (this.env.acquire) return this.env.acquire(r, signal)
    const report = (phase: 'downloading' | 'verifying', n: number, total: number, message = '') => {
      if (
        item.status === phase &&
        item.received !== undefined &&
        n - item.received < 512 * 1024 &&
        n !== total
      )
        return
      Object.assign(item, { status: phase, received: n, total, message })
      this.notify()
    }
    if (r.version === versions[r.id]) {
      if (r.id === 'codex') {
        const value = await prepareRuntime(signal, (s) => {
          if (s.status === 'downloading' || s.status === 'verifying')
            report(s.status, s.received, s.total, s.message)
        })
        return { ...value, version: r.version }
      }
      try {
        const local = await localCli(r.id, signal)
        if (local) return local
      } catch {
        signal.throwIfAborted()
      }
    }
    if (r.id === 'pi') {
      await this.ensure('node')
      signal.throwIfAborted()
    }
    const path = await installRelease(r, {
      signal,
      root: this.env.root ?? join(runtimeDirectory(), 'cli'),
      report,
      offline: (this.expires.get(r) ?? Infinity) <= Date.now(),
      probe: (path) => probe(r.id, managedCli(r.id, r.version, path), signal)
    })
    return managedCli(r.id, r.version, path)
  }
  private async run(row: CliItem, signal: AbortSignal, rollback?: string) {
    const { id } = row
    const initial = { ...row }
    let prior: Executable | undefined
    try {
      prior = selectedCli(id)
    } catch {
      /* 被替换的文件不能作为回退目标 */
    }
    row.status = 'checking'
    row.message = ''
    delete row.loginHelp
    delete row.received
    delete row.total
    this.notify()
    try {
      if (row.manual) {
        await localCli(id, signal)
        row.current = versions[id]
        row.source = 'system'
        row.status = 'ready'
        row.message = '本机版本检查通过。请通过读取模型确认登录。'
        return
      }
      const r = rollback ? chooseRelease(row, this.history, rollback) : this.target(row)
      if (!r) throw Error('尚未提供此平台或版本的兼容包。')
      row.version = r.version
      const next = await this.acquire(r, row, signal)
      signal.throwIfAborted()
      if (next.version !== r.version) throw Error('启动的程序版本与清单不一致。')
      const activate = stageCli(id, next)
      const switching =
        prior &&
        (prior.version !== next.version || prior.binary !== next.binary || prior.entry !== next.entry)
      for (;;) {
        while (switching && this.env.busy()) {
          if (row.status !== 'pending') {
            row.status = 'pending'
            row.message = '已有任务正在使用，空闲时切换。'
            this.notify()
          }
          await delay(500, undefined, { signal })
        }
        signal.throwIfAborted()
        const commit = { ...row, current: r.version, source: next.source }
        if (initial.current && initial.current !== r.version) commit.previous = initial.current
        if (rollback) commit.policy = 'pinned'
        try {
          await this.persist(commit, undefined, () => {
            signal.throwIfAborted()
            if (switching && this.env.busy()) throw resumed
            activate()
          })
          break
        } catch (error) {
          if (error !== resumed) throw error
        }
      }
      row.status = 'ready'
      row.message = id === 'node' ? '已完成版本检查。' : '启动自检通过。读取模型时检查登录。'
    } catch (e) {
      let fallback = prior
      if (prior)
        try {
          fallback = selectedCli(id)
        } catch {
          fallback = undefined
        }
      if (!fallback && initial.current && initial.current !== row.version && !signal.aborted) {
        const older = chooseRelease(initial, this.history, initial.current)
        if (older)
          try {
            fallback = await this.acquire(older, row, signal)
            useCli(id, fallback)
          } catch {
            /* 使用原错误 */
          }
      }
      delete row.current
      delete row.previous
      delete row.source
      if (initial.current) row.current = initial.current
      if (initial.previous) row.previous = initial.previous
      row.policy = initial.policy
      if (fallback) row.source = fallback.source
      row.status = fallback ? 'ready' : signal.aborted ? 'idle' : 'error'
      const details = e instanceof RuntimeError ? e.details : { systemCode: systemCode(e) }
      row.message =
        (signal.aborted ? '操作已取消。' : message(e, row.manual ? external[id] : undefined)) +
        (fallback ? '已保留上次可用版本。' : '')
      if (!signal.aborted) this.env.failed?.(row, details)
      if (!fallback) throw new RuntimeError(row.message, details)
    } finally {
      const recheck = this.jobs.get(id)?.recheck
      this.jobs.delete(id)
      if (recheck && !signal.aborted) this.updateTarget(row, row.version)
      this.notify()
    }
  }
  get busy() {
    return this.jobs.size > 0
  }
  async close() {
    clearTimeout(this.timer)
    this.stopped.abort()
    await Promise.allSettled([...this.jobs.values()].map((j) => j.done))
    await this.saved
    if (this.initialized) for (const id of ids) useCli(id)
  }
}

// 只输出相对用户目录的命令模板，不把真实用户目录放进面板状态。
function loginCommand(id: CliId, cli: Executable) {
  if (id === 'node') return '此程序无需登录。'
  const win = process.platform === 'win32'
  const root = win
    ? '$env:LOCALAPPDATA\\OrcaDeviceBridge\\runtime'
    : process.platform === 'darwin'
      ? '$HOME/Library/Application Support/OrcaDeviceBridge/runtime'
      : '$HOME/.local/share/orca-device-bridge/runtime'
  const quoted = (p: string) => {
    const rel = p.slice(runtimeDirectory().length)
    if (!p.startsWith(runtimeDirectory() + (win ? '\\' : '/')) || !/^[A-Za-z0-9.\\/_-]+$/.test(rel))
      throw Error('请核对运行环境安装位置。')
    return '"' + root + rel + '"'
  }
  const node = cli.entry && selectedCli('node')
  const program = node && node.source === 'system' ? 'node' : quoted(node ? node.binary : cli.binary)
  return (
    (id === 'codex' ? codexLoginHint : '') +
    (win ? '在 PowerShell 执行 & ' : '在终端执行 ') +
    program +
    (cli.entry
      ? ' ' + quoted(cli.entry) + '，进入后输入 /login'
      : id === 'codex'
        ? ' login'
        : ' auth login')
  )
}
