import { existsSync, readFileSync, rmSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isBridgeLog } from './chat-log.ts'
import { atomicWrite } from './install.ts'

// 聊天记录与本机 Pi 自己的会话放在同一个目录。这里记下哪些是设备桥写的，清除时不碰其他文件。
export class ChatFiles {
  private readonly file: string
  private paths: Set<string>

  constructor(directory: string) {
    this.file = join(directory, 'chats.json')
    let paths: unknown
    try {
      paths = JSON.parse(readFileSync(this.file, 'utf8'))
    } catch {
      /* 还没有保存过。 */
    }
    this.paths = new Set(
      Array.isArray(paths)
        ? paths.filter((path) => typeof path === 'string' && isAbsolute(path) && existsSync(path))
        : []
    )
  }

  count() {
    return this.paths.size
  }

  add(path: string) {
    if (!this.paths.has(path)) {
      this.paths.add(path)
      this.save()
    }
    return this.paths.size
  }

  // 返回没能删除的数量。
  clear() {
    for (const path of this.paths) {
      try {
        // 位置相同但已换成别的文件时，只从名单里去掉。
        if (existsSync(path) && isBridgeLog(path)) rmSync(path)
        this.paths.delete(path)
      } catch {
        /* 文件被占用，保留在名单中，下次再删。 */
      }
    }
    this.save()
    return this.paths.size
  }

  private save() {
    try {
      atomicWrite(this.file, JSON.stringify([...this.paths]))
    } catch {
      /* 名单保存失败不影响聊天，再次打开这份记录时会重新登记。 */
    }
  }
}
