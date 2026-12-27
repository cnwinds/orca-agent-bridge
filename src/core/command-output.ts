import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'

const inline = 30_000
const preview = 2048
const page = 16 * 1024
const maxBytes = 16 * 1024 * 1024
const sessionBytes = 64 * 1024 * 1024
const maxFiles = 32
const pattern = /^\.bridge-output\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\/(0|[1-9]\d{0,7})\.txt$/
const link = (id: string, offset: number) => '.bridge-output/' + id + '/' + offset + '.txt'

// 只有精确匹配的会话内只读引用才能走此入口。虚拟路径从不传给操作系统。
export function outputPath(path: string, root?: string) {
  if (path.length > 4096 || path.split(/[\\/]/).includes('..')) return
  const local = root && isAbsolute(path) ? relative(root, path) : path
  const m = pattern.exec(local.replaceAll('\\', '/').replace(/^\.\//, ''))
  if (m) return { id: m[1], offset: Number(m[2]) }
}

type Saved = { fd: number; size: number; encoding: string }

function discard(fd: number) {
  try {
    closeSync(fd)
  } catch {
    // 文件在创建后即已取消目录项，进程退出也会释放句柄。
  }
}

// 用独占句柄保留匿名临时文件，项目、中心和聊天记录中均不留下实际文件路径。
function temporary() {
  const name = join(tmpdir(), 'bridge-output-' + randomUUID())
  const fd = openSync(name, 'wx+', 0o600)
  try {
    unlinkSync(name)
    return fd
  } catch (e) {
    discard(fd)
    throw e
  }
}

function decode(data: Buffer, more: boolean, encoding: string) {
  // 预览和分页的边界落在多字节字符内时留到下一页。
  const decoder = new TextDecoder(encoding, { ignoreBOM: true })
  const text = decoder.decode(data, { stream: more })
  let used = data.length
  if (more && decoder.decode()) {
    while (used > data.length - 4 && used > 0) {
      used--
      const tail = new TextDecoder(encoding, { ignoreBOM: true })
      tail.decode(data.subarray(0, used), { stream: true })
      if (!tail.decode()) break
    }
  }
  return { text, used }
}

export class CommandOutputs {
  private readonly files = new Map<string, Saved>()
  private size = 0

  capture() {
    return new Capture((file) => {
      while (this.files.size >= maxFiles || this.size + file.size > sessionBytes) {
        const oldest = this.files.keys().next().value!
        const previous = this.files.get(oldest)!
        discard(previous.fd)
        this.files.delete(oldest)
        this.size -= previous.size
      }
      const id = randomUUID()
      this.files.set(id, file)
      this.size += file.size
      return link(id, 0)
    })
  }

  read({ id, offset }: { id: string; offset: number }) {
    const file = this.files.get(id)
    if (!file || offset >= file.size) return
    const bytes = Buffer.alloc(Math.min(page, file.size - offset))
    for (let i = 0; i < bytes.length;) {
      const n = readSync(file.fd, bytes, i, bytes.length - i, offset + i)
      if (!n) throw Error('命令输出读取不完整。')
      i += n
    }
    // 给逐行读取的工具留出提示行，避免换行密集的页面被默认行数上限截断。
    let end = bytes.length
    for (let i = 0, lines = 0; i < end; i++) {
      if (bytes[i] === 10 && ++lines === 1998) end = i + 1
    }
    const { text, used } = decode(bytes.subarray(0, end), offset + end < file.size, file.encoding)
    const next = offset + used
    return next < file.size ? '[Next page: ' + link(id, next) + ']\n' + text : text
  }

  close() {
    for (const file of this.files.values()) discard(file.fd)
    this.files.clear()
    this.size = 0
  }
}

class Capture {
  private readonly save: (file: Saved) => string
  private fd?: number
  private readonly head = Buffer.alloc(inline)
  private size = 0
  private failed = false
  private readonly utf8 = new TextDecoder('utf-8', { fatal: true })
  private encoding = 'utf-8'

  constructor(save: (file: Saved) => string) {
    this.save = save
  }

  append(chunk: Buffer) {
    if (this.size + chunk.length > maxBytes) return false
    if (process.platform === 'win32' && this.encoding === 'utf-8') {
      try {
        this.utf8.decode(chunk, { stream: true })
      } catch {
        this.encoding = 'gb18030'
      }
    }
    if (this.size < inline) chunk.copy(this.head, this.size)
    const previous = this.size
    this.size += chunk.length
    if (this.size <= inline || this.failed) return true
    try {
      if (this.fd === undefined) {
        this.fd = temporary()
        this.write(this.head.subarray(0, previous))
      }
      this.write(chunk)
    } catch {
      this.failed = true
      this.cancel()
    }
    return true
  }

  private write(data: Buffer) {
    for (let i = 0; i < data.length;) {
      const n = writeSync(this.fd!, data, i, data.length - i)
      if (!n) throw Error('命令输出保存失败。')
      i += n
    }
  }

  cancel() {
    if (this.fd !== undefined) discard(this.fd)
    this.fd = undefined
  }

  finish() {
    // Windows 受限令牌下 PowerShell 可能仍使用 GBK，按整条流判断，避免误判跨块字符。
    if (process.platform === 'win32') {
      try {
        this.utf8.decode()
      } catch {
        this.encoding = 'gb18030'
      }
      if (this.encoding === 'gb18030') {
        try {
          new TextDecoder(this.encoding)
        } catch {
          this.encoding = 'utf-8'
        }
      }
    }
    if (this.size <= inline) {
      return decode(this.head.subarray(0, this.size), false, this.encoding).text
    }
    const { text, used } = decode(this.head.subarray(0, preview), true, this.encoding)
    const hint =
      this.fd === undefined
        ? 'Could not save full output. Only the preview is available.'
        : 'Read captured output with the file read tool (session only): ' +
          this.save({ fd: this.fd, size: this.size, encoding: this.encoding })
    this.fd = undefined
    return '[Output: ' + this.size + ' bytes] ' + hint + '\n' + '[Preview: ' + used + ' bytes]\n' + text
  }
}
