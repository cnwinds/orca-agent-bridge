import { createServer, type TLSSocket, type Server } from 'node:tls'
import { readFileSync, unlinkSync } from 'node:fs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import type { Provider } from '../protocol.ts'
import type { Windows } from '../core/native-catalog.ts'
import { newIdentity } from '../core/transport.ts'
import { piDirectory } from './hosted.ts'
import { atomicWrite, routeFile } from './install.ts'
import { createPiServer } from './pi-server.ts'
import type { NativeEvent, NativeServer, NativeWindow } from './types.ts'

type Launch = { args: string[]; cwd: string }
type Binding = {
  windows: Windows
  // 每个 Pi Chat 窗口各有一个会话，cwd 是 Orca 启动它的目录。
  window: (cwd: string, event: (event: NativeEvent) => void) => NativeWindow
  closed: (reason: string) => void
}
const limit = 2 * 1024 * 1024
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
  private closed = false
  constructor(directory: string, binding: Binding) {
    this.path = routeFile(directory)
    this.binding = binding
    this.directory = piDirectory(binding.windows)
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
    server.on('error', () => this.close('Pi Chat 连接异常，正在重新接入。'))
    const addr = server.address()
    if (this.closed || !addr || typeof addr === 'string' || addr.address !== '127.0.0.1') {
      server.close()
      throw Error('未能在本机启动 Pi Chat 连接。')
    }
    const publish = () =>
      atomicWrite(
        this.path,
        JSON.stringify({
          port: addr.port,
          windows: ['pi'],
          certificate: identity.cert,
          expires: Date.now() + lifetime,
          token: this.token
        })
      )
    publish()
    // 进程崩溃时路由仍在五分钟内过期。重载后的实例有自己的令牌，旧实例不能覆盖它。
    this.renewal = setInterval(() => {
      if (this.closed) return
      try {
        if (!this.owns()) return this.close('Pi Chat 授权已被替换。')
        publish()
      } catch {
        this.close('无法续期 Pi Chat 授权，请检查启动器目录。')
      }
    }, lifetime / 2)
    this.renewal.unref()
  }

  private owns() {
    return JSON.parse(readFileSync(this.path, 'utf8')).token === this.token
  }
  get providers() {
    return Object.keys(this.binding.windows) as Provider[]
  }
  // 已打开的窗口沿用原来的列表，发送时再按新目录核对。
  // retain 中的服务这次没有读到目录时沿用旧目录，避免中断正在使用它的会话。
  update(windows: Windows, retain: Provider[] = []) {
    const next = { ...windows }
    for (const id of retain) {
      const previous = this.binding.windows[id]
      if (!next[id] && previous) next[id] = previous
    }
    this.directory = piDirectory(next)
    this.binding.windows = next
  }
  offers(provider: Provider, model: string) {
    return !this.closed && !!this.binding.windows[provider]?.data.some((row) => row.model === model)
  }
  label(provider: Provider, model: string) {
    return this.directory.label(provider, model)
  }
  private serve(socket: TLSSocket, { args, cwd }: Launch): NativeServer {
    const { catalog, find, resolve } = this.directory
    const window = this.binding.window(cwd, (event) => api.event(event))
    const api: NativeServer = createPiServer(
      { ...window, catalog, find, route: resolve },
      (packet) => {
        if (socket.destroyed || !socket.writable) return
        const frame = JSON.stringify(packet) + '\n'
        if (Buffer.byteLength(frame) > limit || socket.writableLength > 2 * limit) {
          socket.destroy()
          return
        }
        socket.write(frame)
      },
      args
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
    const { args, cwd } = launch as Record<string, unknown>
    if (
      Array.isArray(args) &&
      args.length <= 128 &&
      args.every((x) => typeof x === 'string' && x.length <= 4096) &&
      typeof cwd === 'string' &&
      cwd.length <= 4096
    )
      return { args, cwd }
  }
  private connect(socket: TLSSocket) {
    socket.on('error', () => socket.destroy())
    if (this.closed || this.sockets.size >= connections) return socket.destroy()
    this.sockets.set(socket, undefined)
    let buffer = ''
    let api: NativeServer | undefined
    socket.once('close', () => {
      this.sockets.delete(socket)
      api?.close()
    })
    socket.setTimeout(5000, () => socket.destroy())
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      try {
        buffer += chunk
        let end
        while ((end = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 1)
          if (this.closed || Buffer.byteLength(line) > limit) return socket.destroy()
          if (!api) {
            const launch = this.authenticate(line)
            if (!launch) return socket.destroy()
            api = this.serve(socket, launch)
            this.sockets.set(socket, api)
            socket.setTimeout(0)
            socket.write('OK\n')
          } else if (line.trim()) api.receive(JSON.parse(line))
        }
        if (buffer.length > (api ? limit : 16384)) socket.destroy()
      } catch {
        socket.destroy()
      }
    })
  }
  close(reason = '') {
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
      api?.event({ type: 'closed', text: reason || '设备桥已结束此次会话。' })
      if (socket.writable) socket.end()
      if (!socket.destroyed) socket.setTimeout(1000, () => socket.destroy())
    }
    this.binding.closed(reason)
  }
}
