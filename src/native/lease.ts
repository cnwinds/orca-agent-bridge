import { isAbsolute } from 'node:path'
import { createServer, type TLSSocket, type Server } from 'node:tls'
import { readFileSync, unlinkSync } from 'node:fs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import type { Provider } from '../protocol.ts'
import { lineReader } from '../core/lines.ts'
import type { Windows } from '../core/native-catalog.ts'
import { newIdentity } from '../core/transport.ts'
import { piDirectory, combinedDirectory, type CenterCatalog } from './hosted.ts'
import { atomicWrite, routeFile } from './install.ts'
import { shrinkImage } from './images.ts'
import { createPiServer } from './pi-server.ts'
import type { NativeEvent, NativeServer, NativeWindow } from './types.ts'

type Launch = { args: string[]; cwd: string; agentDir?: string }
type Binding = {
  centers?: CenterCatalog[]
  windows: Windows
  // 每个 Pi Chat 窗口各有一个会话，cwd 是 Orca 启动它的目录。
  window: (cwd: string, event: (event: NativeEvent) => void) => NativeWindow
  closed: () => void
  // 中心支持图片、恢复会话和子任务，可以列出 Ultra 这类强度。
  chat?: boolean
  // 启动器程序，用来缩小图片。
  launcher?: string
  // 某个窗口建立或打开了一份聊天记录。
  saved?: (path: string) => void
}
// Orca 一次最多发送 64 MB 图片，编码后更长。
const inputLimit = 96 * 1024 * 1024
const outputLimit = 128 * 1024 * 1024
const lifetime = 5 * 60 * 1000
// 窗口打开后一直保持连接，闲置窗口不占用中心会话。
const connections = 64
const prefix = 'pi '

// 本机 Pi Chat 的入口。只负责启动器握手、目录和窗口连接，会话由工作机控制器管理。
export class NativeLease {
  private directory: ReturnType<typeof piDirectory>
  private readonly binding: Binding
  private readonly path: string
  private readonly token = randomBytes(32).toString('base64url')
  private readonly abort = new AbortController()
  private readonly sockets = new Map<TLSSocket, NativeServer | undefined>()
  private listener?: Server
  private renewal?: NodeJS.Timeout
  private endpoint?: { port: number; certificate: string }
  private closed = false
  constructor(directory: string, binding: Binding) {
    this.path = routeFile(directory)
    this.binding = binding
    this.directory = binding.centers
      ? combinedDirectory(binding.centers)
      : piDirectory(binding.windows, binding.chat)
  }
  async listen() {
    const identity = await newIdentity(true)
    if (this.closed) throw Error('授权已结束。')
    const server = (this.listener = createServer(
      { ...identity, minVersion: 'TLSv1.3', handshakeTimeout: 4000 },
      (s) => this.connect(s)
    ))
    server.maxConnections = connections
    const ready = once(server, 'listening', { signal: this.abort.signal })
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true, signal: this.abort.signal })
    await ready
    // 此后的错误来自个别窗口接入失败，不影响已打开的窗口。
    server.on('error', () => {})
    const addr = server.address()
    if (this.closed || !addr || typeof addr === 'string' || addr.address !== '127.0.0.1') {
      server.close()
      throw Error('未能在本机启动 Pi Chat 连接。')
    }
    this.endpoint = { port: addr.port, certificate: identity.cert }
    this.publish()
    // 进程崩溃时路由仍在五分钟内过期。
    this.renewal = setInterval(() => this.renew(), lifetime / 2)
    this.renewal.unref()
  }

  private publish() {
    atomicWrite(
      this.path,
      JSON.stringify({
        ...this.endpoint,
        // 中心都不可用时不接受新窗口，已打开的窗口等中心恢复后继续使用。
        windows: this.directory.catalog.data.length ? ['pi'] : [],
        expires: Date.now() + lifetime,
        token: this.token
      })
    )
  }
  // 重载后的实例有自己的令牌，旧实例不能覆盖它。已经打开的窗口继续使用当前连接。
  private renew() {
    if (this.closed || !this.endpoint) return
    try {
      if (this.owns()) this.publish()
      else clearInterval(this.renewal)
    } catch {
      /* 暂时无法写入时下次再试，不影响已打开的窗口。 */
    }
  }

  private owns() {
    return JSON.parse(readFileSync(this.path, 'utf8')).token === this.token
  }
  get providers() {
    return Object.keys(this.binding.windows) as Provider[]
  }
  updateCenters(centers: CenterCatalog[]) {
    const available = !!this.directory.catalog.data.length
    this.directory = combinedDirectory(centers)
    this.binding.centers = centers
    if (available !== !!this.directory.catalog.data.length) this.renew()
  }
  // 已打开的窗口沿用原来的列表，发送时再按新目录核对。
  // retain 中的服务这次没有读到目录时沿用旧目录，避免中断正在使用它的会话。
  update(windows: Windows, retain: Provider[] = []) {
    const next = { ...windows }
    for (const id of retain) {
      const previous = this.binding.windows[id]
      if (!next[id] && previous) next[id] = previous
    }
    this.directory = piDirectory(next, this.binding.chat)
    this.binding.windows = next
  }
  offers(provider: Provider, model: string) {
    return !this.closed && !!this.binding.windows[provider]?.data.some((row) => row.model === model)
  }
  label(provider: Provider, model: string) {
    return this.directory.label(provider, model)
  }
  // 聊天记录已被清除，打开的窗口也不能再带上旧的对话。
  forget() {
    for (const api of this.sockets.values()) api?.forget()
  }
  private serve(socket: TLSSocket, { args, cwd, agentDir }: Launch): NativeServer {
    const { catalog, find, resolve } = this.directory
    const { launcher, saved } = this.binding
    const window = this.binding.window(cwd, (event) => api.event(event))
    const api: NativeServer = createPiServer(
      { ...window, catalog, find, route: resolve },
      (packet) => {
        if (socket.destroyed || !socket.writable) return
        // 窗口长时间不读取时只能断开，否则积压会耗尽内存。
        if (socket.writableLength > outputLimit) return void socket.destroy()
        socket.write(JSON.stringify(packet) + '\n')
      },
      args,
      {
        cwd,
        agentDir,
        saved,
        shrink: launcher ? (image, max) => shrinkImage(launcher, image, max) : undefined
      }
    )
    return api
  }
  // 首行为启动信息和令牌。令牌长度固定，启动信息中的空格不影响拆分。
  private authenticate(line: string): Launch | undefined {
    const token = Buffer.from(line.slice(-this.token.length))
    if (
      line.length > 16384 ||
      !line.startsWith(prefix) ||
      line.at(-this.token.length - 1) !== ' ' ||
      token.length !== this.token.length ||
      !timingSafeEqual(token, Buffer.from(this.token))
    )
      return
    const launch: unknown = JSON.parse(line.slice(prefix.length, -this.token.length - 1))
    if (!launch || typeof launch !== 'object') return
    const { args, cwd, agentDir } = launch as Record<string, unknown>
    if (
      Array.isArray(args) &&
      args.length <= 128 &&
      args.every((x) => typeof x === 'string' && x.length <= 4096) &&
      typeof cwd === 'string' &&
      cwd.length <= 4096
    )
      return {
        args,
        cwd,
        // 只在本机目录保存。旧版启动器不提供位置，此时不保存。
        ...(typeof agentDir === 'string' &&
          agentDir.length <= 4096 &&
          isAbsolute(agentDir) &&
          !/^[\\/]{2}/.test(agentDir) && { agentDir })
      }
  }
  private connect(socket: TLSSocket) {
    socket.on('error', () => socket.destroy())
    if (this.closed || this.sockets.size >= connections) return socket.destroy()
    this.sockets.set(socket, undefined)
    let api: NativeServer | undefined
    const read = lineReader(
      inputLimit,
      (line) => {
        if (this.closed || socket.destroyed) return
        if (api) return api.receive(JSON.parse(line))
        const launch = this.authenticate(line)
        if (!launch) return void socket.destroy()
        api = this.serve(socket, launch)
        this.sockets.set(socket, api)
        socket.setTimeout(0)
        socket.write('OK\n')
      },
      // 通过认证的窗口发来坏数据时只忽略这一条。
      () => {
        if (!api) socket.destroy()
      }
    )
    let early = 0
    socket.once('close', () => {
      this.sockets.delete(socket)
      api?.close()
    })
    socket.setTimeout(5000, () => socket.destroy())
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      // 没有通过认证的连接只能发送很少的数据。
      if (!api && (early += chunk.length) > 16384 && !chunk.includes('\n')) return socket.destroy()
      read(chunk)
    })
  }
  close() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.renewal)
    this.abort.abort()
    if (this.listener?.listening) this.listener.close()
    // 只清理本次授权，防止重载时删除新实例的连接信息。
    try {
      if (this.owns()) unlinkSync(this.path)
    } catch {
      /* 路由最迟五分钟后过期，不影响本机使用。 */
    }
    for (const [socket, api] of this.sockets) {
      api?.event({ type: 'closed', text: '设备桥已结束此次会话。' })
      if (socket.writable) socket.end()
      if (!socket.destroyed) socket.setTimeout(1000, () => socket.destroy())
    }
    this.binding.closed()
  }
}
