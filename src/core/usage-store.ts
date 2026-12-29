import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { basename, dirname, join, relative, isAbsolute } from 'node:path'
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { runtimeDirectory } from './runtime.ts'
import { usagePeriods } from '../protocol.ts'
import type {
  DeviceUsage,
  DeviceLimit,
  ModelSummary,
  Provider,
  UsageSettings,
  UsageSummary,
  UsageTotals
} from '../protocol.ts'
import type { Counts } from './meter.ts'
import { estimateCost } from './pricing.ts'

export const hour = 3_600_000
export const storageError = '用量记录读写失败，请检查本机存储并重载插件。'

export function usageFile(pluginDir: string) {
  // Orca 的安装目录末级是每版内容哈希，父级插件键随更新保持稳定。
  const profile = process.env.ORCA_USER_DATA_PATH || 'default'
  const source = /^[0-9a-f]{64}$/.test(basename(pluginDir)) ? dirname(pluginDir) : pluginDir
  const key = createHash('sha256')
    .update(profile + '\0' + source)
    .digest('hex')
    .slice(0, 24)
  return join(dirname(runtimeDirectory()), 'usage', key, 'usage.sqlite')
}
export type RequestInfo = {
  device: string
  agent: Provider
  model: string
  effort: string
}
export function midnight(now: number, offset = 0) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() + offset)
  return d.getTime()
}

function prepareDatabase(file: string) {
  const parent = dirname(file)
  if (!isAbsolute(file) || /^[\\/]{2}/.test(file) || parent === dirname(parent))
    throw Error(storageError)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const dir = lstatSync(parent)
  if (
    !dir.isDirectory() ||
    relative(realpathSync.native(parent), parent) !== '' ||
    (process.platform !== 'win32' && (dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0))
  )
    throw Error(storageError)
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const entry = lstatSync(file + suffix, { throwIfNoEntry: false })
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw Error(storageError)
  }
  const main = lstatSync(file, { throwIfNoEntry: false })
  if (main && (!main.isFile() || main.nlink !== 1)) throw Error(storageError)
  if (process.platform === 'win32') return
  // SQLite 自行建库可能采用 0644。先独占创建空文件，旧库只收紧权限。
  if (!main) closeSync(openSync(file, 'wx', 0o600))
  else if (main.mode & 0o077) chmodSync(file, main.mode & 0o600)
  if (lstatSync(file).mode & 0o077) throw Error(storageError)
}

function totals(): UsageTotals {
  return {
    turns: 0,
    tokens: 0,
    reported: 0,
    input: 0,
    uncached: 0,
    cached: 0,
    output: 0,
    priced: 0,
    nanoUsd: 0
  }
}
function summary(): UsageSummary {
  return { ...totals(), blocked: 0, models: [] }
}

// 首次统计或保存策略时创建数据库。每条记录只包含计量字段，禁止传入整条消息。
export class Ledger {
  private db: DatabaseSync
  private cleaned = 0
  static exists(path: string) {
    return path !== ':memory:' && !!lstatSync(path, { throwIfNoEntry: false })
  }
  readonly recovered: number
  constructor(path: string, initialPolicy?: UsageSettings) {
    const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined
    if (!sqlite) throw Error('当前 Orca 不支持本地用量数据库。')
    if (path !== ':memory:') prepareDatabase(path)
    const db = (this.db = new sqlite.DatabaseSync(path, { allowExtension: false }))
    try {
      db.exec(`
        PRAGMA busy_timeout = 500;
        PRAGMA trusted_schema = OFF;
        PRAGMA locking_mode = EXCLUSIVE;
        PRAGMA synchronous = FULL;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS config(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS turns(
          id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, device TEXT NOT NULL,
          agent TEXT NOT NULL, owner TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
          status TEXT NOT NULL, steps INTEGER NOT NULL DEFAULT 0,
          total INTEGER, input INTEGER, output INTEGER, cached INTEGER, reasoning INTEGER,
          uncached INTEGER NOT NULL DEFAULT 0, priced INTEGER NOT NULL DEFAULT 0,
          nanoUsd INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS usage_ts ON turns(ts);
        CREATE INDEX IF NOT EXISTS usage_device ON turns(device,ts);
        CREATE INDEX IF NOT EXISTS usage_owner ON turns(owner,ts);
        CREATE INDEX IF NOT EXISTS usage_status ON turns(status);
      `)
      if (!db.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name='uncached'").get())
        this.upgradePricing()
      // 首次建表与写入策略一并提交。旧版中断留下的空库可恢复，有记录的库不能补默认策略。
      if (
        initialPolicy &&
        !db.prepare('SELECT 1 FROM config LIMIT 1').get() &&
        !db.prepare('SELECT 1 FROM turns LIMIT 1').get()
      )
        this.put('policy', initialPolicy)
      this.recovered = Number(
        db.prepare("UPDATE turns SET status='interrupted' WHERE status='running'").run().changes
      )
      db.exec('COMMIT')
    } catch (e) {
      db.close()
      throw e
    }
  }
  private upgradePricing() {
    // 0.15.2 及更早版本把缓存缺报写成 0，只有明确命中时才能补出未命中量。
    this.db.exec(`
      ALTER TABLE turns ADD COLUMN uncached INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE turns ADD COLUMN priced INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE turns ADD COLUMN nanoUsd INTEGER NOT NULL DEFAULT 0;
      UPDATE turns SET uncached=input-cached
      WHERE cached>0 AND cached<=input AND output>=0 AND input+output=total;
    `)
    // 已计过价的轮次不能用合并数重算，尤其不能重复计入部分已估价的调用。
    const rows = this.db.prepare(`
      SELECT id,agent,model,ts,input,cached,output,total FROM turns
      WHERE priced=0 AND nanoUsd=0 AND input>0 AND cached+uncached=input
        AND output>=0 AND input+output=total AND status!='blocked'
    `)
    const update = this.db.prepare('UPDATE turns SET priced=total,nanoUsd=? WHERE id=?')
    for (const row of rows.iterate()) {
      const c = {
        input: Number(row.input),
        cached: Number(row.cached),
        output: Number(row.output),
        total: Number(row.total)
      }
      const cost = estimateCost(String(row.model), c, Number(row.ts), String(row.agent))
      if (cost != null) update.run(cost, row.id)
    }
  }
  close() {
    this.db.close()
  }
  atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  read<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM config WHERE key=?').get(key)
    return row ? JSON.parse(String(row.value)) : undefined
  }
  entries(prefix: string) {
    return this.db
      .prepare('SELECT key,value FROM config WHERE key GLOB ? ORDER BY rowid')
      .all(prefix + '*')
      .map((r) => [String(r.key).slice(prefix.length), JSON.parse(String(r.value))] as const)
  }
  put(key: string, value: unknown) {
    this.db
      .prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)')
      .run(key, JSON.stringify(value))
  }
  cleanup(now: number) {
    if (this.cleaned === midnight(now)) return
    this.db.prepare('DELETE FROM turns WHERE ts<?').run(midnight(now, -89))
    this.cleaned = midnight(now)
  }
  start(r: RequestInfo, owner: string, now: number, blocked = false) {
    this.cleanup(now)
    return Number(
      this.db
        .prepare('INSERT INTO turns (ts,device,agent,owner,model,effort,status) VALUES(?,?,?,?,?,?,?)')
        .run(now, r.device, r.agent, owner, r.model, r.effort, blocked ? 'blocked' : 'running')
        .lastInsertRowid
    )
  }
  removeUnsent(id: number, device: string) {
    return (
      this.db
        .prepare(
          "DELETE FROM turns WHERE id=? AND device=? AND status='running' AND total IS NULL AND steps=0"
        )
        .run(id, device).changes === 1
    )
  }
  note(id: number, c: Counts) {
    const valid = (n?: number): n is number => n != null && Number.isSafeInteger(n) && n >= 0
    if (!valid(c.total) || !c.total) return
    const row = this.db
      .prepare("SELECT agent,model,ts FROM turns WHERE id=? AND status!='blocked'")
      .get(id)
    if (!row) return
    // 两项合计超过总量时无法确认哪项有误，只保留总量。
    const conflict = valid(c.input) && valid(c.output) && c.input + c.output > c.total
    const input = !conflict && valid(c.input) && c.input <= c.total ? c.input : 0
    const output = !conflict && valid(c.output) && c.output <= c.total ? c.output : 0
    const cached = valid(c.cached) && c.cached <= input ? c.cached : undefined
    const uncached = cached == null ? 0 : input - cached
    const cost = estimateCost(String(row.model), c, Number(row.ts), String(row.agent))
    this.db
      .prepare(
        `UPDATE turns SET total=coalesce(total,0)+?,
     input=coalesce(input,0)+?,output=coalesce(output,0)+?,
     cached=coalesce(cached,0)+?,reasoning=coalesce(reasoning,0)+?,
     uncached=uncached+?,priced=priced+?,nanoUsd=nanoUsd+?
     WHERE id=? AND status!='blocked'`
      )
      .run(
        c.total,
        input,
        output,
        cached ?? 0,
        valid(c.reasoning) && c.reasoning <= output ? c.reasoning : 0,
        uncached,
        cost == null ? 0 : c.total,
        cost ?? 0,
        id
      )
  }
  step(id: number) {
    this.db.prepare('UPDATE turns SET steps=steps+1 WHERE id=?').run(id)
  }
  finish(id: number, status: 'complete' | 'failure' | 'interrupted') {
    this.db.prepare("UPDATE turns SET status=? WHERE id=? AND status='running'").run(status, id)
  }
  turns(device: string, now: number) {
    const row = this.db
      .prepare("SELECT count(*) AS n FROM turns WHERE device=? AND ts>=? AND status!='blocked'")
      .get(device, midnight(now))!
    return Number(row.n)
  }
  recent(owner: string, agent: Provider, now: number) {
    // 固定限额与智能控制互切时，之前没有确定归属的轮次仍受每小时上限约束。
    return this.db
      .prepare(
        `SELECT device,ts FROM turns WHERE ts>? AND agent=? AND
      (owner=? OR owner=? OR ?=?) AND status!='blocked' ORDER BY ts`
      )
      .all(now - hour, agent, owner, agent, agent, owner) as { device: string; ts: number }[]
  }
  pending(owner: string, at: number) {
    return this.db
      .prepare(
        `SELECT model,effort FROM turns WHERE owner=? AND
       (status='running' OR ts>=?) AND status!='blocked'`
      )
      .all(owner, at) as { model: string; effort: string }[]
  }
  // 单次、同窗口的余额变化仅用于在途额度预留的保守估计，不分摊到工作机用量。
  sample(owner: string, from: number, to: number) {
    const rows = this.db
      .prepare(
        `SELECT model,effort,status FROM turns WHERE owner=? AND
      ts>=? AND ts<? AND status!='blocked' LIMIT 2`
      )
      .all(owner, from, to)
    return rows.length === 1 && rows[0].status === 'complete' ? rows[0] : undefined
  }
  summary(device: string, now: number, limit: DeviceLimit, status: string): DeviceUsage {
    // 按中心本地自然日统计。周一起算，本周起点一定在含今天的 7 日内。
    const date = new Date(now)
    const today = midnight(now)
    const yesterday = midnight(now, -1)
    const week = midnight(now, -((date.getDay() + 6) % 7))
    const seven = midnight(now, -6)
    const month = midnight(now, 1 - date.getDate())
    const result: DeviceUsage = {
      limit,
      today: summary(),
      yesterday: summary(),
      week: summary(),
      seven: summary(),
      month: summary(),
      status
    }
    const data = this.db
      .prepare(
        `SELECT agent,model,effort,ts>=? AS today,(ts>=? AND ts<?) AS yesterday,
      ts>=? AS week,ts>=? AS seven,ts>=? AS month,
      sum(status!='blocked') AS turns,sum(status='blocked') AS blocked,
      coalesce(sum(total),0) AS tokens,count(total) AS reported,
      sum(CASE WHEN input+output<=total THEN input ELSE 0 END) AS input,
      sum(CASE WHEN input+output<=total THEN output ELSE 0 END) AS output,
      sum(CASE WHEN input+output<=total AND cached<=input THEN cached ELSE 0 END) AS cached,
      sum(uncached) AS uncached,sum(priced) AS priced,sum(nanoUsd) AS nanoUsd
      FROM turns WHERE device=? AND ts>=? AND ts<?
      GROUP BY agent,model,effort,today,yesterday,week,seven,month ORDER BY turns DESC`
      )
      .all(today, yesterday, today, week, seven, month, device, Math.min(month, seven), midnight(now, 1))
    for (const { value: span } of usagePeriods) {
      const dest = result[span]
      const models = new Map<string, ModelSummary>()
      for (const row of data) {
        if (!row[span]) continue
        dest.blocked += Number(row.blocked)
        if (!row.turns) continue
        const key = JSON.stringify([row.agent, row.model, row.effort])
        const target = models.get(key) ?? {
          agent: row.agent as Provider,
          model: String(row.model),
          effort: String(row.effort),
          ...totals()
        }
        for (const idx of [
          'turns',
          'tokens',
          'reported',
          'input',
          'uncached',
          'cached',
          'output',
          'priced',
          'nanoUsd'
        ] as const) {
          dest[idx] += Number(row[idx])
          target[idx] += Number(row[idx])
        }
        models.set(key, target)
      }
      dest.models = [...models.values()].sort((a, b) => b.turns - a.turns).slice(0, 30)
    }
    return result
  }
}
