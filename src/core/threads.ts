import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

// 中心为工作机保存的 Codex 会话。内容由 Codex 存在它自己的目录里，这里只记下归属。
export type SavedThread = {
  id: string
  device: string
  workspace: string
  // 账号所在的 Codex 目录，空值为中心默认目录。会话只能在创建它的目录里打开。
  home: string
  // 上轮因额度中断时仅保留中心侧的身份摘要。下次接入优先选其他可用登录。
  limitedAccount?: string
  resumeBlocked?: true
  full: boolean
  at: number
}

const maximum = 5000

function valid(row: unknown): row is SavedThread {
  if (!row || typeof row !== 'object') return false
  const { id, device, workspace, home, full, at } = row as Record<string, unknown>
  return (
    [id, device, workspace, home].every((value) => typeof value === 'string') &&
    /^[A-Za-z0-9_-]{1,64}$/.test(id as string) &&
    typeof full === 'boolean' &&
    typeof at === 'number'
  )
}

export class Threads {
  private readonly file?: string
  private rows?: Map<string, SavedThread>
  // 正在使用的会话，值在它的进程退出后完成。
  private readonly held = new Map<string, Promise<void>>()

  // 没有文件时只在本次运行期间有效。
  constructor(file?: string) {
    this.file = file
  }

  private load() {
    if (this.rows) return this.rows
    const rows = new Map<string, SavedThread>()
    if (this.file) {
      try {
        const data: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
        if (Array.isArray(data)) for (const row of data) if (valid(row)) rows.set(row.id, row)
      } catch {
        /* 首次使用或记录损坏。损坏时旧会话不再恢复，由工作机补上最近的对话。 */
      }
    }
    return (this.rows = rows)
  }

  private save() {
    if (!this.file) return
    const temporary = this.file + '.' + process.pid + '.tmp'
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      writeFileSync(temporary, JSON.stringify([...this.load().values()]), { mode: 0o600 })
      renameSync(temporary, this.file)
    } catch {
      // 保存失败只影响重启后的恢复，不影响正在进行的会话。
      rmSync(temporary, { force: true })
    }
  }

  // 设备、项目和执行权限都相同才能恢复。其他设备报来的标识一律当作不存在。
  find(id: string, { device, workspace, full }: Pick<SavedThread, 'device' | 'workspace' | 'full'>) {
    const row = this.load().get(id)
    if (row?.device === device && row.workspace === workspace && row.full === full) return row
  }

  put(row: SavedThread) {
    const rows = this.load()
    rows.delete(row.id)
    rows.set(row.id, row)
    // 最久没有使用的先失去恢复资格。
    while (rows.size > maximum) rows.delete(rows.keys().next().value!)
    this.save()
  }

  remove(ids: readonly string[]) {
    for (const id of ids) this.load().delete(id)
    this.save()
  }

  ofDevice(device: string) {
    return [...this.load().values()].filter((row) => row.device === device)
  }
  // 异步等待账号与执行器期间，其他窗口可能已经占用、替换或删除原记录。
  // 最后一次检查与 hold 之间不能让出事件循环。
  canResume(row: SavedThread) {
    return (
      this.load().get(row.id) === row &&
      !this.held.has(row.id) &&
      !row.resumeBlocked &&
      !row.limitedAccount
    )
  }

  // 同一个会话只能由一个进程打开。窗口重开时，上一个进程可能还没有退出，稍等片刻。
  async claim(id: string): Promise<boolean> {
    const held = this.held.get(id)
    if (held) {
      let timer: NodeJS.Timeout | undefined
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3000)
      })
      await Promise.race([held, late])
      clearTimeout(timer)
    }
    return !this.held.has(id)
  }
  hold(id: string, until: Promise<void>) {
    const done = until.then(() => {
      if (this.held.get(id) === done) this.held.delete(id)
    })
    this.held.set(id, done)
  }
}
