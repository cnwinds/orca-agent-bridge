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
import type { NativeEvent, NativeServer } from './types.ts'

type Current = () => boolean
type Binding = {
  windows: Windows
  workspace: string
  fullAccess: boolean
  canReplace: () => boolean
  start: (model: string, provider: Provider, isCurrent: Current) => Promise<void>
  send: (
    text: string,
    effort: string | undefined,
    model: string | undefined,
    isCurrent: Current
  ) => Promise<void>
  cancel: () => void
  rejected: (reason: string) => void
  // 会话已结束，授权仍然有效。
  release: () => void
  closed: (reason: string) => void
}
type Owner = { api: NativeServer; socket: TLSSocket; sending: boolean }
const limit = 2 * 1024 * 1024
const lifetime = 5 * 60 * 1000
const prefix = 'pi '

// 当前项目的 Pi Chat 入口。同时只服务一个会话，新窗口可以接替空闲会话，目录探测不占用会话。
export class NativeLease {
  private directory: ReturnType<typeof piDirectory>
  private readonly binding: Binding
  private readonly path: string
  private readonly token = randomBytes(32).toString('base64url')
  private readonly abort = new AbortController()
  private readonly sockets = new Set<TLSSocket>()
  private listener?: Server
  private owner?: Owner
  private waiting?: {
    resolve: (x: { model: string; effort?: string }) => void
    reject: (e: Error) => void
  }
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
    server.maxConnections = 8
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
          workspace: this.binding.workspace,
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
  get fullAccess() {
    return this.binding.fullAccess
  }
  get claimed() {
    return !!this.owner
  }
  // 已打开的窗口沿用原来的列表，发送时再按新目录核对。
  update(windows: Windows) {
    this.directory = piDirectory(windows)
    this.binding.windows = windows
  }
  offers(provider: Provider, model: string) {
    return !!this.binding.windows[provider]?.data.some((row) => row.model === model)
  }
  label(provider: Provider, model: string) {
    return this.directory.label(provider, model)
  }
  // 执行器和沙箱权限在会话启动时固定，切换时必须结束会话。窗口保留，下一条消息按新权限接入。
  changeAccess(fullAccess: boolean) {
    let valid = false
    try {
      valid = !this.closed && this.owns()
    } catch {
      /* 路由不可读时按失效处理。 */
    }
    if (!valid) {
      this.close('授权已失效，正在重新接入。')
      throw Error('授权已失效，请稍后重试。')
    }
    this.binding.fullAccess = fullAccess
    this.end('执行权限已切换，请重新发送这条消息。')
  }
  ready(model: string, effort?: string) {
    this.waiting?.resolve({ model, effort })
    this.waiting = undefined
  }
  event(event: NativeEvent) {
    if (!this.closed) this.owner?.api.event(event)
  }
  end(reason: string) {
    this.owner?.api.event({ type: 'lost', text: reason })
    this.release(reason)
  }
  private release(reason: string) {
    if (this.closed || !this.owner) return
    // 先使旧会话所有回调失效。关闭旧线程和执行器时可能同步触发 stop 或 closed。
    this.owner = undefined
    this.waiting?.reject(Error(reason || 'Pi Chat 已关闭。'))
    this.waiting = undefined
    this.binding.release()
  }
  private open(api: NativeServer, socket: TLSSocket, model: string, provider: Provider) {
    if (this.closed || socket.destroyed) return Promise.reject(Error('此次授权不可用。'))
    if (!this.offers(provider, model)) return Promise.reject(Error('中心未授权使用该模型。'))
    const previous = this.owner
    if (previous) {
      if (this.waiting || previous.sending || !this.binding.canReplace()) {
        const reason = '另一个 Pi Chat 正在启动、执行任务或等待审批，请等它结束后再试。'
        this.binding.rejected(reason)
        return Promise.reject(Error(reason))
      }
      // 同一窗口换用另一个中心服务时只更换会话，其他窗口则让出连接。
      this.release('')
      if (previous.api !== api) {
        previous.api.event({ type: 'closed', text: '已切换到新的 Pi Chat。' })
        this.hangUp(previous.socket)
      }
      if (this.closed) return Promise.reject(Error('授权已结束。'))
    }
    const owner = (this.owner = { api, socket, sending: false })
    const isCurrent = () => !this.closed && this.owner === owner && !socket.destroyed
    return new Promise<{ model: string; effort?: string }>((resolve, reject) => {
      this.waiting = { resolve, reject }
      void this.binding.start(model, provider, isCurrent).catch((e) => {
        if (isCurrent()) this.release(e instanceof Error ? e.message : '')
      })
    })
  }
  private async send(api: NativeServer, text: string, effort?: string, model?: string) {
    const owner = this.owner
    if (!owner || owner.api !== api || owner.socket.destroyed) throw Error('授权已结束。')
    // 在工作区核对完成之前，控制器状态仍可能是空闲。此时不能让新窗口接管。
    owner.sending = true
    try {
      await this.binding.send(
        text,
        effort,
        model,
        () => !this.closed && this.owner === owner && !owner.socket.destroyed
      )
    } finally {
      owner.sending = false
    }
  }
  private serve(socket: TLSSocket, args: string[]): NativeServer {
    const { catalog, resolve } = this.directory
    const api: NativeServer = createPiServer(
      {
        catalog,
        route: resolve,
        open: (model, provider) => this.open(api, socket, model, provider),
        send: (text, effort, model) => this.send(api, text, effort, model),
        cancel: () => {
          if (this.owner?.api === api) this.binding.cancel()
        },
        stop: () => {
          if (this.owner?.api === api) this.release('')
        }
      },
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
  // 首行为启动参数和令牌。令牌长度固定，参数中的空格不影响拆分。
  private authenticate(line: string): string[] | undefined {
    const token = Buffer.from(line.slice(-this.token.length))
    if (
      line.length > 16384 ||
      !line.startsWith(prefix) ||
      line.at(-this.token.length - 1) !== ' ' ||
      token.length !== this.token.length ||
      !timingSafeEqual(token, Buffer.from(this.token))
    )
      return
    const args: unknown = JSON.parse(line.slice(prefix.length, -this.token.length - 1))
    if (
      Array.isArray(args) &&
      args.length <= 128 &&
      args.every((x) => typeof x === 'string' && x.length <= 4096)
    )
      return args
  }
  private connect(socket: TLSSocket) {
    socket.on('error', () => socket.destroy())
    if (this.closed || this.sockets.size >= 8) return socket.destroy()
    this.sockets.add(socket)
    let buffer = ''
    let api: NativeServer | undefined
    socket.once('close', () => {
      this.sockets.delete(socket)
      if (api && this.owner?.api === api) this.release('Pi Chat 连接已断开。')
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
            const args = this.authenticate(line)
            if (!args) return socket.destroy()
            api = this.serve(socket, args)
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
  private hangUp(socket: TLSSocket) {
    if (socket.writable) socket.end()
    if (!socket.destroyed) socket.setTimeout(1000, () => socket.destroy())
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
    this.waiting?.reject(Error(reason || '授权已结束。'))
    this.waiting = undefined
    const owner = this.owner
    this.owner = undefined
    owner?.api.event({ type: 'closed', text: reason || '设备桥已结束此次会话。' })
    for (const socket of this.sockets) this.hangUp(socket)
    this.binding.closed(reason)
  }
}
