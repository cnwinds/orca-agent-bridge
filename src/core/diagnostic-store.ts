// 独立的本地滚动诊断日志存储。只持久化 Diagnostic 原始结构，不保存派生 message。
// 所有记录内容写盘都走有界异步队列并按阈值压缩重写，避免每次整文件重写。
// 存储失败不抛入任务主流程：启动失败立即降级为有界内存，运行中连续失败后降级；
// 损坏行只在内存里被消毒函数过滤，并通过重写从磁盘清除，不回传也不外泄。
import {
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync
} from 'node:fs'
import { open, rename } from 'node:fs/promises'
import { dirname, isAbsolute, relative } from 'node:path'
import type { FileHandle } from 'node:fs/promises'
import type { Diagnostic } from '../protocol.ts'

export const defaultMaxBytes = 10 * 1024 * 1024
export const defaultMaxAge = 7 * 24 * 3_600_000
export const defaultLimit = 1000
// 连续写盘失败达到该次数后停止写盘，降级为有界内存。
const maxFailures = 3
const tempSuffix = '.tmp'

export type DiagnosticStoreOptions = {
  maxBytes?: number
  maxAge?: number
  limit?: number
  now?: () => number
}

function positive(value: number | undefined, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

// 与 usage-store 相同的目录检查：拒绝根目录、网络路径、符号链接和硬链接，收紧文件权限。
// 返回现有文件大小；文件不存在返回 -1，等首次追加时再创建。
function prepare(file: string): number {
  if (!isAbsolute(file) || /^[\\/]{2}/.test(file)) throw Error('诊断日志路径不可用。')
  const parent = dirname(file)
  if (parent === dirname(parent)) throw Error('诊断日志路径不可用。')
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const dir = lstatSync(parent)
  if (!dir.isDirectory() || relative(realpathSync.native(parent), parent) !== '')
    throw Error('诊断日志路径不可用。')
  if (process.platform !== 'win32') {
    if (dir.mode & 0o077) chmodSync(parent, 0o700)
    if (dir.uid !== process.getuid?.() || (lstatSync(parent).mode & 0o077) !== 0)
      throw Error('诊断日志路径不可用。')
  }
  for (const suffix of ['', tempSuffix]) {
    const entry = lstatSync(file + suffix, { throwIfNoEntry: false })
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw Error('诊断日志路径不可用。')
  }
  const main = lstatSync(file, { throwIfNoEntry: false })
  if (main && process.platform !== 'win32' && main.mode & 0o077) {
    chmodSync(file, 0o600)
    if ((lstatSync(file).mode & 0o077) !== 0) throw Error('诊断日志路径不可用。')
  }
  return main ? main.size : -1
}

// 追加或重写前重验：父目录未被替换，文件与临时文件仍是链接数为 1 的普通文件，
// 防止启动后路径被换成符号链接、目录或硬链接。
function revalidate(file: string) {
  const parent = dirname(file)
  const dir = lstatSync(parent)
  if (!dir.isDirectory() || relative(realpathSync.native(parent), parent) !== '')
    throw Error('诊断日志路径不可用。')
  for (const suffix of ['', tempSuffix]) {
    const entry = lstatSync(file + suffix, { throwIfNoEntry: false })
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw Error('诊断日志路径不可用。')
  }
}

// 超预算的旧文件只读末尾若干字节，避免把无关内容装进内存；首个残缺行随后被丢弃。
function readTail(file: string, bytes: number): string {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const start = Math.max(0, size - bytes)
    const length = size - start
    const buffer = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, start + offset)
      if (read <= 0) break
      offset += read
    }
    return buffer.toString('utf8', 0, offset)
  } finally {
    closeSync(fd)
  }
}

// 追加或重写都按句柄循环写，处理部分写入；句柄用完即关，之后重命名替换才安全。
async function writeThrough(handle: FileHandle, data: string): Promise<number> {
  const buffer = Buffer.from(data, 'utf8')
  let offset = 0
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset)
    if (bytesWritten <= 0) throw Error('诊断日志写入停滞。')
    offset += bytesWritten
  }
  return buffer.length
}

async function append(file: string, data: string): Promise<number> {
  const handle = await open(file, 'a', 0o600)
  try {
    return await writeThrough(handle, data)
  } finally {
    await handle.close().catch(() => {})
  }
}

export class DiagnosticStore {
  private readonly file?: string
  private readonly sanitize: (raw: unknown) => Diagnostic | undefined
  private readonly maxBytes: number
  private readonly maxAge: number
  private readonly limit: number
  private readonly now: () => number
  // 内存行按插入顺序保存，是全部有效内容的权威视图；读取时按时间倒序输出副本。
  private rows: Diagnostic[] = []
  // 等待追加的序列化行，与 rows 的尾部一一对应；超限时连同内存行一起丢弃，保住最新记录。
  private queue: string[] = []
  private queueBytes = 0
  private diskBytes = 0
  private minAt: number | undefined
  private chain: Promise<void> = Promise.resolve()
  private drainQueued = false
  private compactQueued = false
  // clear 等结构性重置时递增；进行中的重写完成后据此放弃过期的内存快照。
  private revision = 0
  private corrupt = false
  private failures = 0
  private closed = false
  private _volatile = false
  private _dropped = 0

  constructor(
    file: string | undefined,
    sanitize: (raw: unknown) => Diagnostic | undefined,
    options: DiagnosticStoreOptions = {}
  ) {
    this.sanitize = typeof sanitize === 'function' ? sanitize : () => undefined
    this.maxBytes = positive(options.maxBytes, defaultMaxBytes)
    this.maxAge = positive(options.maxAge, defaultMaxAge)
    this.limit = Math.max(1, Math.floor(positive(options.limit, defaultLimit)))
    this.now = options.now ?? Date.now
    if (file === undefined) {
      this._volatile = true
      return
    }
    try {
      const size = prepare(file)
      this.file = file
      this.load(file, size)
      this.cleanup()
    } catch {
      // 启动即失败：只保留内存，不再尝试写盘。
      this._volatile = true
      this.rows = []
      this.queue = []
      this.queueBytes = 0
      this.minAt = undefined
    }
  }

  get dropped() {
    return this._dropped
  }

  get volatile() {
    return this._volatile
  }

  private load(file: string, size: number) {
    // 文件还不存在：没有可加载的内容，等首次追加时再创建。
    if (size <= 0) return
    this.diskBytes = size
    let text = size > this.maxBytes ? readTail(file, this.maxBytes) : readFileSync(file, 'utf8')
    if (size > this.maxBytes) {
      const newline = text.indexOf('\n')
      if (newline < 0) text = ''
      else text = text.slice(newline + 1)
    }
    let invalid = 0
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        invalid++
        continue
      }
      const row = this.sanitize(parsed)
      if (row) {
        this.rows.push(row)
        if (
          Object.entries(parsed as object).some(
            ([k, v]) => !Object.hasOwn(row, k) || row[k as keyof Diagnostic] !== v
          )
        )
          invalid++
      } else invalid++
    }
    // 损坏或无效行占用空间却不可见，安排一次重写把它们从磁盘清除。
    this.corrupt = invalid > 0
    this.recomputeMinAt()
  }

  // 启动、读取和写入都执行保留期清理；10 MiB 与保留期先到先清理。
  private cleanup() {
    const cutoff = this.now() - this.maxAge
    if (this.minAt !== undefined && this.minAt < cutoff) {
      this.rows = this.rows.filter((row) => row.at >= cutoff)
      this.recomputeMinAt()
      this.scheduleCompact()
    }
    if (!this._volatile && (this.corrupt || this.diskBytes + this.queueBytes > this.maxBytes))
      this.scheduleCompact()
  }

  private recomputeMinAt() {
    let min: number | undefined
    for (const row of this.rows) if (min === undefined || row.at < min) min = row.at
    this.minAt = min
  }

  private enqueue(op: () => Promise<void>) {
    const run = async () => {
      try {
        await op()
      } catch {
        this.failed()
      }
    }
    this.chain = this.chain.then(run, run)
  }

  private scheduleDrain() {
    if (this._volatile || this.closed || this.drainQueued) return
    this.drainQueued = true
    this.enqueue(async () => {
      this.drainQueued = false
      await this.drain()
    })
  }

  private scheduleCompact() {
    if (this._volatile || this.closed || this.compactQueued) return
    this.compactQueued = true
    this.enqueue(async () => {
      this.compactQueued = false
      await this.compact()
    })
  }

  private async drain() {
    const file = this.file
    if (!file || this._volatile || this.closed || !this.queue.length) return
    if (this.diskBytes + this.queueBytes > this.maxBytes) return this.compact()
    const revision = this.revision
    const lines = this.queue.splice(0)
    this.queueBytes = 0
    const data = lines.join('')
    try {
      revalidate(file)
      const written = await append(file, data)
      this.diskBytes += written
      this.failures = 0
    } catch {
      // 写入失败的行按原顺序排回队首，由下次触发重试；连续失败后降级。
      if (revision !== this.revision) return
      this.queue = [...lines, ...this.queue].slice(-this.limit)
      this.queueBytes = Buffer.byteLength(this.queue.join(''), 'utf8')
      this.failed()
    }
  }

  // 重写时以内存有效内容为准，同时清空等待队列（其中行都在内存里），追加与重写不会交错。
  private async compact() {
    const file = this.file
    if (!file || this._volatile || this.closed) return
    try {
      // 重写前重验路径与链接；失败按写盘失败处理，保留队列等待重试或降级。
      revalidate(file)
      this.queue = []
      this.queueBytes = 0
      const revision = this.revision
      const snapshotCount = this.rows.length
      const cutoff = this.now() - this.maxAge
      const kept = this.rows.filter((row) => row.at >= cutoff)
      // 从最新往回收集能放进预算的行，装不下的最旧行按保留策略淘汰。
      const lines: string[] = []
      let total = 0
      let index = kept.length
      while (index > 0) {
        const line = JSON.stringify(kept[index - 1]) + '\n'
        const size = Buffer.byteLength(line, 'utf8')
        // 放不进预算的行一律淘汰（含单行超预算的行），重写后必然回到预算内。
        if (total + size > this.maxBytes) break
        lines.push(line)
        total += size
        index--
      }
      const payload = lines.reverse().join('')
      const handle = await open(file + tempSuffix, 'w', 0o600)
      let written: number
      try {
        written = await writeThrough(handle, payload)
      } finally {
        await handle.close().catch(() => {})
      }
      await rename(file + tempSuffix, file)
      // 重写期间新追加的记录已在内存和等待队列里，由后续追加落盘，不得丢弃；
      // 若期间发生过 clear 等重置，则本次快照作废，内存保持重置后的状态。
      if (revision === this.revision)
        this.rows = kept.slice(index).concat(this.rows.slice(snapshotCount))
      this.recomputeMinAt()
      this.diskBytes = written
      this.corrupt = false
      this.failures = 0
    } catch {
      this.failed()
      // 失败未降级时安排重试，直到连续失败触发降级为止。
      if (!this._volatile) this.scheduleCompact()
      return
    }
  }

  private failed() {
    this.failures++
    if (this.failures < maxFailures) return
    this._volatile = true
    this._dropped += this.queue.length
    this.queue = []
    this.queueBytes = 0
    while (this.rows.length > this.limit) {
      this.rows.shift()
      this._dropped++
    }
    this.recomputeMinAt()
  }

  record(row: Diagnostic): void {
    if (this.closed || !row || typeof row !== 'object') {
      this._dropped++
      return
    }
    // 记录同样经过消毒函数：结构不完整或带未放行内容的行直接丢弃，不入内存不落盘。
    let clean: Diagnostic | undefined
    try {
      clean = this.sanitize(row)
    } catch {
      clean = undefined
    }
    if (!clean) {
      this._dropped++
      return
    }
    let copy: Diagnostic & { message?: unknown }
    try {
      copy = { ...clean }
      // 不保存派生 message：即使消毒函数放行该字段，也不会进入内存或磁盘。
      delete copy.message
    } catch {
      this._dropped++
      return
    }
    let text: string
    try {
      text = JSON.stringify(copy)
    } catch {
      this._dropped++
      return
    }
    if (!text) {
      this._dropped++
      return
    }
    const line = text + '\n'
    const bytes = Buffer.byteLength(line, 'utf8')
    if (this._volatile) {
      this.rows.push(copy)
      if (this.rows.length > this.limit) {
        this.rows.shift()
        this._dropped++
      }
    } else {
      // 单行超出预算的记录永远放不进保留空间，直接丢弃。
      if (bytes > this.maxBytes) {
        this._dropped++
        return
      }
      if (this.queue.length >= this.limit) {
        const evicted = this.queue.shift()
        if (evicted) this.queueBytes -= Buffer.byteLength(evicted, 'utf8')
        this.rows.splice(this.rows.length - this.queue.length - 1, 1)
        this._dropped++
        this.recomputeMinAt()
      }
      this.rows.push(copy)
      this.queue.push(line)
      this.queueBytes += bytes
      this.scheduleDrain()
    }
    if (this.minAt === undefined || copy.at < this.minAt) this.minAt = copy.at
    this.cleanup()
  }

  // 返回全部有效行，最近的在前，输出副本避免外部改动存储内容。
  async read(): Promise<Diagnostic[]> {
    this.cleanup()
    return this.rows
      .slice()
      .sort((a, b) => b.at - a.at)
      .map((row) => ({ ...row }))
  }

  // 清空立即生效于内存；磁盘清空走同一条串行队列，失败时不抛出，由降级策略兜底。
  // 期间新记录照常入队，会在随后的重写或追加里落盘，不会被这次清空吞掉。
  async clear(): Promise<void> {
    const diskUnavailable = !!this.file && this._volatile
    this.revision++
    this.rows = []
    this.queue = []
    this.queueBytes = 0
    this.minAt = undefined
    this.corrupt = false
    this._dropped = 0
    if (diskUnavailable) throw Error('无法清理磁盘记录。')
    if (this.closed || this._volatile || !this.file) return
    this.enqueue(async () => {
      await this.compact()
    })
    await this.settled()
    if (this._volatile) throw Error('无法清理磁盘记录。')
  }

  private async settled() {
    let last: Promise<void>
    do {
      last = this.chain
      await last
    } while (last !== this.chain)
  }

  async flush(): Promise<void> {
    if (this.closed) return
    this.scheduleDrain()
    await this.settled()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.scheduleDrain()
    await this.settled()
    this.closed = true
    this.queue = []
    this.queueBytes = 0
  }
}
