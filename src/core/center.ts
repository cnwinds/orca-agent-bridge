import { WebSocketServer, WebSocket } from 'ws'
import { mkdtempSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join, win32, posix } from 'node:path'
import { tmpdir } from 'node:os'
import type { Link } from './transport.ts'
import { AntigravitySession } from '../antigravity/session.ts'
import { agyCatalog, verifiedAgy } from '../antigravity/catalog.ts'
import { CodexSession } from './codex.ts'
import type { CodexEvent, AgentSession } from './api.ts'
import { publishRelease } from '../update/channel.ts'
import { cleanEnv } from './platform.ts'
import { safeModel, safeEffort, type ModelCatalog } from './models.ts'

export type Runtime = {
  pluginDir?: string
  antigravity?: boolean
  binary: string
  lab?: { env: NodeJS.ProcessEnv; endpoint: string }
}
export const safeId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)
export { safeModel } from './models.ts'
export function validPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length < 4096 &&
    !/[\0-\x1f]|^[\\/]{2}/.test(path) &&
    (win32.isAbsolute(path) || posix.isAbsolute(path))
  )
}
export function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

// 每个获准连接至多开启一个独立的 app-server。不接受远端传入的可执行文件、环境变量、配置或 URL。
export function serveConnection(link: Link, config: Runtime) {
  let agyLookup: AbortController | undefined
  let agyCache: { at: number; value: ModelCatalog } | undefined
  let current: Central | undefined
  let probe: CodexSession | undefined
  let cache: { at: number; value: ModelCatalog } | undefined
  let closed = false
  // 旧工作机会忽略与会话无关的能力公告。只在新工作机准备原生授权时启动受限查询。
  const publisher = publishRelease(link, config.pluginDir)
  link.send({ kind: 'nativeFeatures', version: 1, release: publisher.version, agy: true })
  async function listAgy(sid: string) {
    const reject = (why: string) => {
      if (!closed) link.send({ kind: 'nativeModels', sid, agy: true, error: why })
    }
    if (config.antigravity !== true) return reject('请先在中心「作为中心」中启用 Antigravity。')
    if (agyLookup || current || probe) return reject('请等待中心空闲后重试。')
    const ctrl = (agyLookup = new AbortController())
    try {
      if (!agyCache || Date.now() - agyCache.at > 60000)
        agyCache = { at: Date.now(), value: await agyCatalog(ctrl.signal) }
      if (!closed && !ctrl.signal.aborted && config.antigravity)
        link.send({
          kind: 'nativeModels',
          sid,
          agy: true,
          version: verifiedAgy,
          catalog: agyCache.value
        })
      else reject('中心已关闭 Antigravity。')
    } catch (e) {
      reject(
        e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)
          ? e.message
          : '中心无法读取 Antigravity 模型。'
      )
    } finally {
      agyLookup = undefined
    }
  }
  async function catalog(sid: string) {
    if (probe || current || agyLookup) throw Error('中心正在处理其他请求。')
    if (cache && Date.now() - cache.at < 60_000) {
      link.send({ kind: 'nativeModels', sid, catalog: cache.value })
      return
    }
    const dir = mkdtempSync(join(tmpdir(), 'device-models-'))
    try {
      probe = new CodexSession({
        catalogOnly: true,
        binary: config.binary,
        cwd: dir,
        env: config.lab?.env ?? cleanEnv(),
        testEndpoint: config.lab?.endpoint
      })
      const timer = setTimeout(() => probe?.close(), 8000)
      try {
        cache = { value: await probe.models(), at: Date.now() }
      } finally {
        clearTimeout(timer)
      }
      if (!closed) link.send({ kind: 'nativeModels', sid, catalog: cache.value })
    } finally {
      probe?.close()
      probe = undefined
      // Windows 上子进程退出前仍占用 cwd。异步重试，清理失败不能再次回复同一请求。
      void rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }).catch(() => {})
    }
  }
  function stop() {
    const c = current
    current = undefined
    c?.stop()
  }
  link.onClose(() => {
    closed = true
    agyLookup?.abort()
    probe?.close()
    stop()
  })
  link.onMessage((packet) => {
    try {
      if (!record(packet) || !safeId(packet.sid)) throw Error('未知会话')
      const sid = packet.sid
      if (publisher.serve(packet)) return
      if (packet.kind === 'nativeModels') {
        if (packet.agy === true) {
          void listAgy(sid).catch(() => link.close())
          return
        }
        void catalog(sid).catch(() => {
          if (!closed)
            try {
              link.send({ kind: 'nativeModels', sid, error: true })
            } catch {
              link.close()
            }
        })
        return
      }
      if (packet.kind === 'start') {
        if (packet.agy === true && (!config.antigravity || !agyCache)) {
          link.send({
            kind: 'event',
            sid,
            event: { type: 'closed', text: '请先在中心启用 Antigravity，再重新授权。' }
          })
          return
        }
        if (current || probe || agyLookup || !validPath(packet.workspace) || !safeModel(packet.model))
          throw Error('启动参数错误')
        const central = new Central(link, sid, () => {
          if (current === central) stop()
        })
        current = central
        central
          .start(
            config,
            packet.workspace,
            packet.model,
            packet.fullAccess === true,
            packet.nativeControls === true,
            packet.agy === true
          )
          .catch((e) =>
            central.fail(
              e instanceof Error && /[\u4e00-\u9fff]/.test(e.message) && !('code' in e)
                ? e.message
                : '无法启动中心会话，请检查 Codex 登录与版本。'
            )
          )
        return
      }
      if (!current || current.sid !== sid) return
      if (packet.kind === 'stop') {
        stop()
        return
      }
      current.receive(packet)
    } catch {
      stop()
      link.close()
    }
  })
  return () => {
    agyLookup?.abort()
    agyCache = undefined
    current?.disableAgy()
  }
}

class Central {
  readonly sid: string
  private link: Link
  private discard: () => void
  private server?: WebSocketServer
  private peer?: WebSocket
  private agent?: AgentSession
  private agy?: AntigravitySession
  disableAgy() {
    if (this.agy) this.fail('中心已关闭 Antigravity。')
  }
  private dir?: string
  private ended = false
  private state: 'starting' | 'ready' | 'busy' = 'starting'
  private approval = ''
  private timer?: NodeJS.Timeout
  constructor(link: Link, sid: string, discard: () => void) {
    this.link = link
    this.sid = sid
    this.discard = discard
  }
  private emit(event: CodexEvent) {
    if (this.ended) return
    if (event.type === 'ready' || event.type === 'complete' || event.type === 'failure') {
      clearTimeout(this.timer)
      this.state = 'ready'
      this.approval = ''
    }
    if (event.type === 'approval' || event.type === 'edit') this.approval = event.id
    try {
      this.link.send({ kind: 'event', sid: this.sid, event })
    } catch {
      this.link.close()
    }
    if (event.type === 'closed') this.discard()
  }
  fail(reason: string) {
    this.emit({ type: 'closed', text: reason })
  }
  async start(
    config: Runtime,
    workspace: string,
    model: string,
    fullAccess: boolean,
    nativeControls: boolean,
    agy: boolean
  ) {
    if (agy) {
      if (!nativeControls || config.antigravity !== true) throw Error('中心尚未启用 Antigravity。')
      this.timer = setTimeout(() => this.fail('中心 Antigravity 准备超时。'), 45000)
      this.agent = this.agy = new AntigravitySession({
        fullAccess,
        model,
        windows: win32.isAbsolute(workspace) && !posix.isAbsolute(workspace),
        emit: (e) => this.emit(e),
        fatal: (reason) => this.fail(reason),
        tool: (data) => {
          if (this.ended || this.state !== 'busy' || !config.antigravity) throw Error()
          this.link.send({ kind: 'agyTool', sid: this.sid, ...data })
        }
      })
      await this.agent.start()
      return
    }
    // 此临时端口只绑定回环，鉴权材料仅供中心的原生 Codex 进程使用。
    const token = randomBytes(32).toString('base64url')
    const server = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      maxPayload: 4 * 1024 * 1024,
      perMessageDeflate: false,
      verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) =>
        !this.ended && !this.peer && req.headers.authorization === 'Bearer ' + token
    })
    this.server = server
    server.on('connection', (peer) => {
      if (this.ended || this.peer) {
        peer.terminate()
        return
      }
      this.peer = peer
      peer.on('error', () => this.fail('中心执行通道出错。'))
      peer.on('close', () => this.fail('中心执行通道已断开。'))
      peer.on('message', (data, binary) => {
        try {
          if (binary) throw Error()
          const request = JSON.parse(data.toString())
          if (!record(request) || typeof request.method !== 'string') throw Error()
          if (!this.ended) this.link.send({ kind: 'exec', sid: this.sid, request })
        } catch {
          this.fail('执行器协议不兼容，已停止会话。')
        }
      })
    })
    server.on('error', () => this.fail('无法建立本地执行通道。'))
    this.timer = setTimeout(() => this.fail('中心准备超时，请检查 Codex 的版本和登录。'), 45000)
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
      server.once('close', resolve)
    })
    if (this.ended) return
    const address = server.address()
    if (!address || typeof address === 'string') throw Error()
    this.dir = mkdtempSync(join(tmpdir(), 'device-session-'))
    this.agent = new CodexSession({
      binary: config.binary,
      endpoint: 'ws://127.0.0.1:' + address.port,
      token,
      environmentId: 'device-' + this.sid,
      cwd: this.dir,
      workspace,
      nativeControls,
      fullAccess,
      model,
      env: config.lab?.env ?? cleanEnv(),
      testEndpoint: config.lab?.endpoint,
      emit: (e) => this.emit(e)
    })
    await this.agent.start()
  }
  receive(packet: Record<string, unknown>) {
    if (this.ended) return
    if (packet.kind === 'agyResult' && this.agy) {
      this.agy.result(packet)
      return
    }
    if (packet.kind === 'result') {
      const msg = packet.data
      // 整个执行器链路不允许被当作 app-server 的 RPC 入口。
      if (
        !this.peer ||
        this.peer.readyState !== WebSocket.OPEN ||
        !record(msg) ||
        this.peer.bufferedAmount > 8 * 1024 * 1024
      )
        throw Error()
      if (
        'method' in msg &&
        (typeof msg.method !== 'string' ||
          !['process/exited', 'process/output', 'process/closed', 'process/started'].includes(
            msg.method
          ))
      )
        throw Error()
      this.peer.send(JSON.stringify(msg))
      return
    }
    const a = this.agent
    if (!a) throw Error()
    if (
      packet.kind === 'prompt' &&
      this.state === 'ready' &&
      typeof packet.text === 'string' &&
      packet.text.trim() &&
      packet.text.length <= 24000
    ) {
      if (packet.model !== undefined && (!safeModel(packet.model) || !packet.model))
        throw Error('模型名无效。')
      if (packet.effort !== undefined && !safeEffort(packet.effort)) throw Error('推理强度无效。')
      this.state = 'busy'
      if (this.agy) {
        if (!safeId(packet.turn)) throw Error()
        this.agy
          .send(packet.text, packet.effort, packet.model, packet.turn)
          .catch(() => this.fail('Antigravity 会话或模型不可用，请重新授权。'))
      } else
        a.send(packet.text, packet.effort, packet.model).catch(() =>
          this.fail('对话启动失败，请检查中心环境。')
        )
    } else if (
      packet.kind === 'approve' &&
      this.state === 'busy' &&
      this.approval &&
      packet.id === this.approval &&
      typeof packet.accept === 'boolean'
    ) {
      this.approval = ''
      a.approve(packet.id, packet.accept)
    } else if (packet.kind === 'cancel' && this.state === 'busy') {
      this.approval = ''
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.fail('取消超时，已关闭会话。'), 12000)
      a.cancel()
    } else if (packet.kind !== 'cancel' && packet.kind !== 'approve') throw Error()
  }
  stop() {
    if (this.ended) return
    this.ended = true
    clearTimeout(this.timer)
    this.peer?.terminate()
    this.server?.close()
    this.agent?.close()
    if (this.dir) {
      const dir = this.dir
      const timer = setTimeout(() => {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
        } catch {}
      }, 1800)
      timer.unref()
    }
  }
}
