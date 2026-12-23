import { randomUUID } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Link } from '../core/transport.ts'
import type { UpdateMode, UpdateState } from '../protocol.ts'
import { versionPattern as offerPattern } from './device.ts'
import { files, verifyRelease, readRelease, newer } from './release.ts'

const chunkSize = 512 * 1024
const maxFile = 8 * 1024 * 1024
const maxTotal = 48 * 1024 * 1024
export type Install = (
  data: Map<string, Buffer>,
  currentDir: string,
  idle: () => boolean
) => Promise<void>
export function installedVersion(dir?: string) {
  if (!dir) return ''
  try {
    const m = JSON.parse(readFileSync(join(dir, 'orca-plugin.json'), 'utf8'))
    if (m.id === 'device-bridge' && typeof m.version === 'string' && offerPattern.test(m.version))
      return m.version as string
  } catch {}
  return ''
}

// 中心只提供正在运行的已签名发行目录。不接受路径、地址或外部命令。
export function publishRelease(link: Link, dir?: string) {
  const version = dir && existsSync(join(dir, 'release.json')) ? installedVersion(dir) : ''
  let data: Map<string, Buffer> | undefined
  let request = '',
    index = 0,
    offset = 0,
    last = 0
  let timer: NodeJS.Timeout | undefined
  function clear() {
    data = undefined
    request = ''
    index = offset = 0
    clearTimeout(timer)
  }
  link.onClose(clear)
  function serve(p: Record<string, unknown>) {
    if (p.kind !== 'releaseGet') return false
    const sid = p.sid
    try {
      if (!version || !dir || p.version !== version || typeof sid !== 'string') throw Error()
      if (sid !== request) {
        if (p.index !== 0 || p.offset !== 0 || Date.now() - last < 2000) throw Error()
        last = Date.now()
        clear()
        data = readRelease(dir)
        request = sid
      }
      if (!data || p.index !== index || p.offset !== offset) throw Error()
      const bytes = data.get(files[index])!
      const part = bytes.subarray(offset, offset + chunkSize)
      const frame = {
        kind: 'releasePart',
        sid,
        index,
        offset,
        size: bytes.length,
        body: part.toString('base64')
      }
      offset += part.length
      if (offset === bytes.length) {
        index++
        offset = 0
      }
      if (index === files.length) clear()
      else {
        clearTimeout(timer)
        timer = setTimeout(clear, 45000)
        timer.unref()
      }
      link.send(frame)
    } catch {
      clear()
      link.send({ kind: 'releasePart', sid, error: true })
    }
    return true
  }
  return { version, serve }
}

// 每次只拉一片，使用固定的文件顺序。只在整包通过签名和版本校验后交给安装器。
export class UpdateClient {
  private sid = ''
  private index = 0
  private offset = 0
  private size = 0
  private received = 0
  private parts: Buffer[] = []
  private data = new Map<string, Buffer>()
  private timer?: NodeJS.Timeout
  private deferred?: NodeJS.Timeout
  private closed = false
  private live: () => boolean
  private link: Link
  private dir: string
  private install: Install
  private state: UpdateState
  private changed: () => void
  private requested = false
  private supportsRemote = false

  constructor(
    link: Link,
    dir: string,
    install: Install,
    state: UpdateState,
    live: () => boolean,
    changed: () => void
  ) {
    this.link = link
    this.dir = dir
    this.install = install
    this.state = state
    this.live = live
    this.changed = () => {
      this.report()
      changed()
    }
    link.onClose(() => this.close())
  }
  private reset() {
    clearTimeout(this.timer)
    clearTimeout(this.deferred)
    this.deferred = undefined
    this.parts = []
    this.data = new Map()
    this.index = this.offset = this.size = this.received = 0
    this.sid = ''
  }
  close() {
    this.closed = true
    this.reset()
  }
  private fail(message: string) {
    if (this.closed) return
    this.reset()
    Object.assign(this.state, { status: 'error', message, percent: 0 })
    this.changed()
  }
  // 仅向声明支持的配对中心上报固定字段。错误详情可能带有本机路径，始终留在工作机。
  private report() {
    const { current, status, mode, percent } = this.state
    if (this.closed || !this.supportsRemote || !current) return
    try {
      this.link.send({
        kind: 'deviceStatus',
        sid: randomUUID(),
        version: current,
        enabled: mode === 'auto' || mode === 'center',
        status,
        percent
      })
    } catch {
      this.link.close()
    }
  }
  offer(value: unknown, remote = false) {
    if (!this.closed && remote && !this.supportsRemote) {
      this.supportsRemote = true
      this.state.remote = true
      this.report()
    }
    if (
      this.closed ||
      this.state.offered ||
      typeof value !== 'string' ||
      !offerPattern.test(value) ||
      !this.state.current
    )
      return
    this.state.offered = value
    this.configure(this.state.mode)
  }
  request(current: unknown, target: unknown) {
    const s = this.state
    if (this.closed || !this.supportsRemote) return
    if (
      (s.mode !== 'center' && s.mode !== 'auto') ||
      current !== s.current ||
      target !== s.offered ||
      !newer(s.offered, s.current) ||
      (s.status !== 'idle' && s.status !== 'error')
    ) {
      this.report()
      return
    }
    this.begin(s.mode, true)
  }
  retry() {
    const s = this.state
    if (s.status !== 'error') return
    if (s.mode === 'center') this.request(s.current, s.offered)
    else this.configure(s.mode)
  }
  configure(mode: UpdateMode) {
    this.begin(mode, false)
  }
  private begin(mode: UpdateMode, requested: boolean) {
    const s = this.state
    if (this.closed || s.status === 'installing') return
    this.requested = requested
    if (mode !== 'off' && mode !== 'center' && (s.status === 'ready' || s.status === 'downloading')) {
      s.mode = mode
      if (s.status === 'ready') s.message = '签名校验通过，更新已就绪。'
      this.changed()
      this.idleChanged()
      return
    }
    this.reset()
    Object.assign(s, { mode, status: 'idle', percent: 0, message: '' })
    if (
      s.offered &&
      newer(s.offered, s.current) &&
      (mode === 'download' || mode === 'auto' || requested)
    ) {
      this.sid = randomUUID()
      s.status = 'downloading'
      this.pull()
    }
    this.changed()
  }
  private pull() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.fail('接收更新超时，请重试。'), 30000)
    this.timer.unref()
    try {
      this.link.send({
        kind: 'releaseGet',
        sid: this.sid,
        version: this.state.offered,
        index: this.index,
        offset: this.offset
      })
    } catch {
      this.fail('下载连接已断开。')
    }
  }
  receive(p: Record<string, unknown>) {
    if (this.closed || !this.sid || p.sid !== this.sid || this.state.status !== 'downloading') return
    try {
      const size = p.size
      if (
        p.error ||
        p.index !== this.index ||
        p.offset !== this.offset ||
        typeof size !== 'number' ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size > maxFile ||
        (this.offset > 0 && size !== this.size) ||
        typeof p.body !== 'string' ||
        p.body.length > Math.ceil(chunkSize / 3) * 4
      )
        throw Error()
      this.size = size
      const part = Buffer.from(p.body, 'base64')
      if (
        part.length !== Math.min(chunkSize, size - this.offset) ||
        !part.length ||
        this.received + part.length > maxTotal
      )
        throw Error()
      this.parts.push(part)
      this.received += part.length
      this.offset += part.length
      this.state.percent = Math.floor((100 * (this.index + this.offset / size)) / files.length)
      if (this.offset === size) {
        this.data.set(files[this.index++], Buffer.concat(this.parts))
        this.parts = []
        this.offset = 0
      }
      if (this.index < files.length) {
        this.pull()
        this.changed()
        return
      }
      clearTimeout(this.timer)
      const version = verifyRelease(this.data)
      if (version !== this.state.offered || !newer(version, this.state.current)) throw Error()
      this.sid = ''
      this.state.status = 'ready'
      this.state.message =
        this.state.mode === 'center'
          ? '中心已请求更新，签名校验通过，将在空闲时安装。'
          : '签名校验通过，更新已就绪。'
      this.changed()
      this.idleChanged()
    } catch {
      this.fail('更新包不完整、版本不符或签名校验失败。已保留原版。')
    }
  }
  private allowInstall() {
    return this.state.mode === 'auto' || (this.state.mode === 'center' && this.requested)
  }
  idleChanged() {
    const s = this.state
    if (this.closed || !this.allowInstall() || s.status !== 'ready' || !this.live()) {
      clearTimeout(this.deferred)
      this.deferred = undefined
      return
    }
    if (!this.deferred) {
      this.deferred = setTimeout(() => {
        this.deferred = undefined
        if (this.allowInstall() && s.status === 'ready' && this.live() && !this.closed) this.apply()
      }, 3000)
      this.deferred.unref()
    }
  }
  apply() {
    if (this.closed || this.state.status !== 'ready' || !this.live())
      throw Error('请等设备桥会话结束再安装更新。')
    clearTimeout(this.deferred)
    this.deferred = undefined
    this.state.status = 'installing'
    this.state.message = '正在安装，插件即将重载。'
    this.changed()
    void this.install(this.data, this.dir, () => !this.closed && this.live())
      .then(() => {
        if (!this.closed) {
          this.reset()
          Object.assign(this.state, { status: 'idle', message: 'Orca 已完成更新，请刷新核对版本。' })
          this.changed()
        }
      })
      .catch((e: unknown) => {
        this.fail(
          e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)
            ? e.message.slice(0, 260)
            : '更新失败，请核对安装来源和 Orca 权限。'
        )
      })
  }
}
