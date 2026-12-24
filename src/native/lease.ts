import { piDirectory } from './hosted.ts'
import { hosted, windowFor } from '../protocol.ts'
import { createServer, type TLSSocket, type Server } from 'node:tls'
import { readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { newIdentity } from '../core/transport.ts'
import { atomicWrite } from './install.ts'
import { createAgyServer } from '../antigravity/native.ts'
import { createNativeServer } from './server.ts'
import { createPiServer } from './pi-server.ts'
import { createCursorServer } from './cursor-server.ts'
import type { ModelCatalog } from '../core/models.ts'
import type { ChatProvider, combineModels } from './combined.ts'
import type { NativeEvent, NativeServer } from './types.ts'

type Binding = {
  windows?: Partial<Record<ChatProvider, ModelCatalog>>
  agyVersion?: string
  agyCatalog?: ModelCatalog
  catalog?: ModelCatalog
  combined?: ReturnType<typeof combineModels>
  workspace: string
  model: string
  fullAccess: boolean
  continuous?: { canReplace: () => boolean; release: () => void }
  start: (
    model: string,
    isCurrent: () => boolean,
    agy: boolean,
    provider?: ChatProvider,
    reviewOnly?: boolean
  ) => Promise<void>
  rejected: (reason: string) => void
  send: (
    text: string,
    effort: string | undefined,
    model: string | undefined,
    isCurrent: () => boolean
  ) => Promise<void>
  cancel: () => void
  release: (reason: string) => void
}
const limit = 2 * 1024 * 1024
const waitMs = 5 * 60 * 1000
// 同时只服务一个原生会话。持续模式允许下个窗口接替空闲会话。目录探测不占用会话。
export class NativeLease {
  private readonly pi?: ReturnType<typeof piDirectory>
  private listener?: Server
  private abort = new AbortController()
  private sockets = new Set<TLSSocket>()
  private owner?: { api: NativeServer; socket: TLSSocket; sending: boolean }
  private waiting?: {
    resolve: (x: { model: string; effort?: string }) => void
    reject: (e: Error) => void
  }
  private token = randomBytes(32).toString('base64url')
  private timer?: NodeJS.Timeout
  private renewal?: NodeJS.Timeout
  private closed = false
  private path: string
  private binding: Binding
  private expires = 0
  private writeRoute?: (expires: number, token: string) => void
  constructor(directory: string, binding: Binding) {
    this.path = join(directory, 'route.json')
    this.binding = binding
    if (
      binding.windows &&
      (Object.keys(binding.windows).some((id) => hosted(id as ChatProvider)) ||
        binding.windows.pi?.data.some((row) => row.model.startsWith('bridge-')))
    )
      this.pi = piDirectory(binding.windows)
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
      ...(this.binding.windows && {
        windows: [
          ...new Set(Object.keys(this.binding.windows).map((id) => windowFor(id as ChatProvider)))
        ]
      }),
      ...(this.binding.agyVersion
        ? { agyVersion: this.binding.agyVersion, both: !!this.binding.agyCatalog }
        : {}),
      certificate: identity.cert
    }
    this.writeRoute = (expires, token) =>
      atomicWrite(this.path, JSON.stringify({ ...info, expires, token }))
    this.writeRoute(this.expires, this.token)
    if (this.binding.continuous) {
      // 进程崩溃时路由仍在五分钟内过期。重载后的实例有自己的令牌，旧实例不能覆盖它。
      this.renewal = setInterval(() => {
        if (this.closed) return
        try {
          if (JSON.parse(readFileSync(this.path, 'utf8')).token !== this.token)
            return this.close('原生会话授权已被替换。')
          this.expires = Date.now() + waitMs
          this.writeRoute!(this.expires, this.token)
        } catch {
          this.close('无法续期原生会话授权，请检查启动器目录。')
        }
      }, waitMs / 2)
      this.renewal.unref()
    } else {
      this.timer = setTimeout(() => this.close('等待原生会话超时，请重新授权。'), waitMs)
      this.timer.unref()
    }
    return this.expires
  }
  get fullAccess() {
    return this.binding.fullAccess
  }
  // 会话启动时已固定执行器和沙箱权限。切换必须废弃旧连接和旧令牌，
  // 只保留项目、目录、模型与授权范围。未使用的单次授权沿用原截止时间。
  changeAccess(fullAccess: boolean) {
    const claimed = !!this.owner
    const token = randomBytes(32).toString('base64url')
    const expires = claimed && !this.automatic ? Date.now() + waitMs : this.expires
    try {
      if (
        this.closed ||
        !this.writeRoute ||
        expires <= Date.now() ||
        JSON.parse(readFileSync(this.path, 'utf8')).token !== this.token
      )
        throw Error()
      this.writeRoute(expires, token)
    } catch {
      this.close('授权已失效，请重新授权。')
      throw Error('授权已失效，请重新授权。')
    }
    this.token = token
    this.expires = expires
    this.binding.fullAccess = fullAccess
    this.closeConnections('权限已切换，请新建 Chat。')
    if (claimed && !this.automatic) {
      this.timer = setTimeout(() => this.close('等待原生会话超时，请重新授权。'), waitMs)
      this.timer.unref()
    }
    return this.automatic ? 0 : expires
  }
  get automatic() {
    return !!this.binding.continuous
  }
  get claimed() {
    return !!this.owner
  }
  get hasConnections() {
    return this.sockets.size > 0
  }
  ready(model: string, effort?: string) {
    this.waiting?.resolve({ model, effort })
    this.waiting = undefined
  }
  event(event: NativeEvent) {
    if (!this.closed) this.owner?.api.event(event)
  }
  private releaseOwner(reason: string) {
    if (this.closed || !this.owner) return
    if (!this.binding.continuous) return this.close(reason)
    // 先使旧窗口所有回调失效。关闭旧线程和执行器时可能同步触发 stop 或 closed。
    const { api, socket } = this.owner
    this.owner = undefined
    this.waiting?.reject(Error(reason || '原生窗口已关闭。'))
    this.waiting = undefined
    api.event({ type: 'closed', text: reason || '原生窗口已关闭。' })
    if (socket.writable) socket.end()
    if (!socket.destroyed) socket.setTimeout(1000, () => socket.destroy())
    this.binding.continuous.release()
  }
  private connect(socket: TLSSocket) {
    socket.on('error', () => socket.destroy())
    if (this.closed || this.sockets.size >= 8) return socket.destroy()
    this.sockets.add(socket)
    const token = this.token
    let authenticated = false
    let catalogOnly = false
    let buffer = ''
    let api: NativeServer
    const applies = () => !this.closed && this.owner?.api === api && !socket.destroyed
    const create = (
      launchFull: boolean,
      agy: boolean,
      window: ChatProvider,
      args?: string[]
    ): NativeServer => {
      const direct = this.binding.windows
      const pi = window === 'pi' ? this.pi : undefined
      const serve = agy
        ? createAgyServer
        : window === 'pi'
          ? createPiServer
          : window === 'cursor'
            ? createCursorServer
            : createNativeServer
      return serve(
        {
          direct: !!direct,
          piRoute: pi?.resolve,
          agyVersion: this.binding.agyVersion,
          workspace: this.binding.workspace,
          model: this.binding.model,
          combined: agy || direct ? undefined : this.binding.combined,
          catalog: agy
            ? (this.binding.agyCatalog ?? this.binding.catalog)
            : direct
              ? (pi?.catalog ?? direct[window])
              : this.binding.catalog,
          fullAccess: this.binding.fullAccess,
          rejected: (reason) => {
            if (!this.closed && !catalogOnly && (!this.owner || applies())) this.binding.rejected(reason)
          },
          open: (model, provider, reviewOnly) => {
            if (!agy && direct && !model) model = direct[window]?.model ?? ''
            if (
              !agy &&
              direct &&
              (windowFor(provider ?? 'codex') !== window ||
                !direct[provider ?? window]?.data.some((row) => row.model === model))
            )
              return Promise.reject(Error('当前智能体未获准使用该模型。'))
            if (this.closed || Date.now() >= this.expires || socket.destroyed)
              return Promise.reject(Error('此次授权不可用。'))
            if (this.owner) {
              const continuous = this.binding.continuous
              if (!continuous) return Promise.reject(Error('此次授权不可用。'))
              if (this.waiting || this.owner.sending || !continuous.canReplace()) {
                const reason = '原生 Chat 正在启动、执行任务或等待审批，请等当前任务结束后再新建对话。'
                this.binding.rejected(reason)
                return Promise.reject(Error(reason))
              }
              this.releaseOwner('已切换到新的原生 Chat。')
              if (this.closed) return Promise.reject(Error('授权已结束。'))
            }
            this.owner = { api, socket, sending: false }
            clearTimeout(this.timer)
            socket.setTimeout(0)
            return new Promise((resolve, reject) => {
              this.waiting = { resolve, reject }
              void this.binding.start(model, applies, agy, provider, reviewOnly).catch(() => {
                if (applies()) this.close('无法核对当前项目或设备，请重新授权。')
              })
            })
          },
          send: async (text, effort, model) => {
            const owner = this.owner
            if (!owner || !applies()) throw Error('授权已结束。')
            // 在工作区核对完成之前，控制器状态仍可能是空闲。此时不能让新窗口接管。
            owner.sending = true
            try {
              await this.binding.send(text, effort, model, applies)
            } finally {
              owner.sending = false
            }
          },
          cancel: () => {
            if (applies()) this.binding.cancel()
          },
          stop: () => {
            if (this.owner?.api === api) this.releaseOwner('')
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
        launchFull,
        args
      )
    }
    socket.once('close', () => {
      this.sockets.delete(socket)
      if (this.owner?.api === api) this.releaseOwner('原生 Chat 连接已断开，授权已停止。')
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
          if (this.closed || token !== this.token || Buffer.byteLength(line) > limit)
            return socket.destroy()
          if (!authenticated) {
            catalogOnly = line.startsWith('catalog ')
            const full = line.startsWith('agy-full ')
            const agy = full || line.startsWith('agy ')
            const window = line.startsWith('pi ')
              ? 'pi'
              : line.startsWith('cursor ')
                ? 'cursor'
                : 'codex'
            const direct = this.binding.windows
            if (
              agy
                ? !this.binding.agyVersion
                : direct
                  ? !direct[window] && !(window === 'pi' && this.pi)
                  : window !== 'codex' || (this.binding.agyVersion && !this.binding.agyCatalog)
            )
              return socket.destroy()
            const extra = window !== 'codex'
            if (line.length > 16384 || (extra && line.at(-token.length - 1) !== ' '))
              return socket.destroy()
            const bytes = Buffer.from(
              extra
                ? line.slice(-token.length)
                : agy
                  ? line.slice(full ? 9 : 4)
                  : catalogOnly
                    ? line.slice('catalog '.length)
                    : line
            )
            if (bytes.length !== this.token.length || !timingSafeEqual(bytes, Buffer.from(this.token)))
              return socket.destroy()
            const args = extra ? JSON.parse(line.slice(window.length + 1, -token.length - 1)) : undefined
            if (
              extra &&
              (!Array.isArray(args) ||
                args.length > 128 ||
                !args.every((x) => typeof x === 'string' && x.length <= 4096))
            )
              return socket.destroy()
            authenticated = true
            api = create(full, agy, window, args)
            socket.setTimeout(agy || extra ? 0 : 45000)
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
        if (buffer.length > (authenticated ? limit : 16384)) socket.destroy()
      } catch {
        socket.destroy()
      }
    })
  }
  close(reason = '') {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.timer)
    clearInterval(this.renewal)
    this.abort.abort()
    if (this.listener?.listening) this.listener.close()
    // 只清理本次授权，防止重载时删除新实例的连接信息。
    try {
      if (JSON.parse(readFileSync(this.path, 'utf8')).token === this.token) {
        if (reason && (!this.binding.agyVersion || this.binding.agyCatalog))
          atomicWrite(this.path, JSON.stringify({ workspace: this.binding.workspace, expires: 0 }))
        else unlinkSync(this.path)
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') reason = '请先在设备桥中恢复本地设置，再重试。'
    }
    this.closeConnections(reason)
    this.binding.release(reason)
  }
  private closeConnections(reason: string) {
    this.waiting?.reject(Error(reason || '授权已结束。'))
    this.waiting = undefined
    const owner = this.owner
    this.owner = undefined
    owner?.api.event({ type: 'closed', text: reason || '设备桥已结束此次会话。' })
    for (const socket of this.sockets) {
      if (socket.writable) socket.end()
      socket.setTimeout(1000, () => socket.destroy())
    }
  }
}
