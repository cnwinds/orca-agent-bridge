import { createServer, type TLSSocket, type Server } from 'node:tls'
import { readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { newIdentity } from '../core/transport.ts'
import { atomicWrite } from './install.ts'
import { createNativeServer } from './server.ts'
import type { ModelCatalog } from '../core/models.ts'
import type { NativeEvent, NativeServer } from './types.ts'

type Binding = {
  catalog?: ModelCatalog
  workspace: string
  model: string
  fullAccess: boolean
  start: (model: string) => Promise<void>
  rejected: (reason: string) => void
  send: (text: string, effort?: string, model?: string) => Promise<void>
  cancel: () => void
  release: (reason: string) => void
}
const limit = 2 * 1024 * 1024
const waitMs = 5 * 60 * 1000
// 一个授权只认领一个 thread/start。Orca 的模型目录探测可能使用另一个短连接。
export class NativeLease {
  private listener?: Server
  private abort = new AbortController()
  private sockets = new Set<TLSSocket>()
  private owner?: NativeServer
  private waiting?: {
    resolve: (x: { model: string; effort?: string }) => void
    reject: (e: Error) => void
  }
  private token = randomBytes(32).toString('base64url')
  private timer?: NodeJS.Timeout
  private closed = false
  private path: string
  private binding: Binding
  private expires = 0
  constructor(directory: string, binding: Binding) {
    this.path = join(directory, 'route.json')
    this.binding = binding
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
    server.on('error', () => this.close('原生会话连接异常，请重新授权。'))
    const addr = server.address()
    if (this.closed || !addr || typeof addr === 'string' || addr.address !== '127.0.0.1') {
      server.close()
      throw Error('未能在本机启动原生会话。')
    }
    this.expires = Date.now() + waitMs
    const info = {
      workspace: this.binding.workspace,
      port: addr.port,
      token: this.token,
      certificate: identity.cert,
      expires: this.expires
    }
    atomicWrite(this.path, JSON.stringify(info))
    this.timer = setTimeout(() => this.close('等待原生会话超时，请重新授权。'), waitMs)
    this.timer.unref()
    return this.expires
  }
  get claimed() {
    return !!this.owner
  }
  ready(model: string, effort?: string) {
    this.waiting?.resolve({ model, effort })
    this.waiting = undefined
  }
  event(event: NativeEvent) {
    if (!this.closed) this.owner?.event(event)
  }
  private connect(socket: TLSSocket) {
    socket.on('error', () => socket.destroy())
    if (this.closed || this.sockets.size >= 8) return socket.destroy()
    this.sockets.add(socket)
    let authenticated = false
    let catalogOnly = false
    let buffer = ''
    let api: NativeServer
    const applies = () => !this.closed && this.owner === api && !socket.destroyed
    api = createNativeServer(
      {
        workspace: this.binding.workspace,
        model: this.binding.model,
        catalog: this.binding.catalog,
        fullAccess: this.binding.fullAccess,
        rejected: (reason) => {
          if (!this.closed && !catalogOnly && (!this.owner || applies())) this.binding.rejected(reason)
        },
        open: (model) => {
          if (this.owner || this.closed || Date.now() >= this.expires || socket.destroyed)
            return Promise.reject(Error('此次授权不可用。'))
          this.owner = api
          clearTimeout(this.timer)
          socket.setTimeout(0)
          return new Promise((resolve, reject) => {
            this.waiting = { resolve, reject }
            void this.binding
              .start(model)
              .catch(() => this.close('无法核对当前项目或设备，请重新授权。'))
          })
        },
        send: async (text, effort, model) => {
          if (!applies()) throw Error('授权已结束。')
          await this.binding.send(text, effort, model)
        },
        cancel: () => {
          if (applies()) this.binding.cancel()
        },
        stop: () => {
          if (this.owner === api) this.close()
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
      }
    )
    socket.once('close', () => {
      this.sockets.delete(socket)
      if (this.owner === api) this.close('原生 Chat 连接已断开，授权已停止。')
      api.close()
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
          if (!authenticated) {
            catalogOnly = line.startsWith('catalog ')
            const bytes = Buffer.from(catalogOnly ? line.slice('catalog '.length) : line)
            if (bytes.length !== this.token.length || !timingSafeEqual(bytes, Buffer.from(this.token)))
              return socket.destroy()
            authenticated = true
            socket.setTimeout(45000)
            socket.write('OK\n')
          } else if (line.trim()) {
            const packet = JSON.parse(line)
            if (
              catalogOnly &&
              ![
                'initialize',
                'initialized',
                'model/list',
                'account/read',
                'config/read',
                'configRequirements/read'
              ].includes(packet?.method)
            ) {
              if (typeof packet?.id === 'number' || typeof packet?.id === 'string')
                socket.write(
                  JSON.stringify({
                    id: packet.id,
                    error: { code: -32601, message: '模型查询连接只支持读取目录。' }
                  }) + '\n'
                )
              continue
            }
            api.receive(packet)
          }
        }
        if (buffer.length > (authenticated ? limit : 64)) socket.destroy()
      } catch {
        socket.destroy()
      }
    })
  }
  close(reason = '') {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.timer)
    this.abort.abort()
    if (this.listener?.listening) this.listener.close()
    // 只清理本次授权，防止重载时删除新实例的连接信息。
    try {
      if (JSON.parse(readFileSync(this.path, 'utf8')).token === this.token) {
        if (reason)
          atomicWrite(this.path, JSON.stringify({ workspace: this.binding.workspace, expires: 0 }))
        else unlinkSync(this.path)
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') reason = '请先在设备桥中恢复本地设置，再重试。'
    }
    this.waiting?.reject(Error(reason || '授权已结束。'))
    this.waiting = undefined
    this.owner?.event({ type: 'closed', text: reason || '设备桥已结束此次会话。' })
    for (const socket of this.sockets) {
      if (socket.writable) socket.end()
      socket.setTimeout(1000, () => socket.destroy())
    }
    this.binding.release(reason)
  }
}
