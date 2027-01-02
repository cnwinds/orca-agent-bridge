import { randomBytes, createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { posix, win32 } from 'node:path'
import { unknownResult } from '../../antigravity/mcp.ts'
import { isWorkOp } from '../../core/work-ops.ts'
import { safeTool } from '../../core/tool-diagnostic.ts'
import { record, type Packet, type Host } from '../process-chat.ts'

export type Identity = { version: string; hashes: Record<string, string> }
export type Dispatch = (files: WorkFiles, name: string, args: Packet) => Promise<Packet>
const cursorOps = new Map([
  ['read', 'fs.read'],
  ['write', 'fs.write'],
  ['ls', 'fs.list'],
  ['grep', 'search'],
  ['delete', 'fs.delete'],
  ['shell', 'shell']
])
const modifies = new Set(['write', 'delete', 'shell'])
const nonce = () => randomBytes(32).toString('hex')
const error = (message: string) => ({ error: 'failed', message })
const requestLimit = 7 * 1024 * 1024

// 摘要按会话保存。别名只用于找到上次读取的摘要，路径仍原样交给工作机复核。
export class WorkFiles {
  private readonly hashes = new Map<string, string>()
  private readonly host: Host
  constructor(host: Host) {
    this.host = host
  }
  async original(path: string) {
    const last = this.hashes.get(this.key(path))
    const result = await this.run('fs.read', { path, limit: 100000 })
    if (
      result.error ||
      result.truncated ||
      typeof result.content !== 'string' ||
      (last && last !== result.sha256)
    ) {
      if (last) this.hashes.set(this.key(path), last)
      throw Error()
    }
    return result.content
  }
  key(path: string) {
    const { windows, workspace } = this.host
    const value = (windows ? win32 : posix).resolve(workspace!, path)
    return windows ? value.toLowerCase() : value
  }
  async run(op: string, args: Packet): Promise<Packet> {
    if (!isWorkOp(op) || Object.hasOwn(args, 'sha256')) throw Error()
    const file = typeof args.path === 'string' ? this.key(args.path) : ''
    const modify = op === 'fs.write' || op === 'fs.delete'
    if (modify && !file) throw Error()
    if (op === 'fs.delete' && !this.hashes.has(file)) {
      const read = await this.run('fs.read', { path: args.path, start: 1, limit: 1 })
      if (read.error) return read
    }
    const raw = await this.host.tool(
      op,
      modify ? { ...args, sha256: this.hashes.get(file) ?? null } : args
    )
    const result: unknown = JSON.parse(raw)
    if (!record(result)) throw Error()
    if (result.error) {
      if (result.error === 'file_not_found') this.hashes.delete(file)
      return result
    }
    if (op === 'fs.read') {
      if (typeof result.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(result.sha256)) throw Error()
      this.hashes.set(file, result.sha256)
    } else if (op === 'fs.write' && typeof args.content === 'string') {
      this.hashes.set(file, createHash('sha256').update(args.content).digest('hex'))
    } else if (op === 'fs.delete') this.hashes.delete(file)
    return result
  }
}

// 每轮新建回环地址。握手完成并确认本轮挑战后才发送用户消息，此后每个请求各自成败。
export class HookChannel {
  private readonly route = '/' + nonce()
  private readonly challenge = nonce()
  private readonly readyToken = nonce()
  private readonly identity: Identity
  private readonly files: WorkFiles
  private readonly host: Host
  private readonly fail: () => void
  private readonly dispatch?: Dispatch
  // 仅限制本机通道未读完的原始 HTTP 请求头和请求体接收，不限制工具执行或会话响应时长。
  private readonly server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000 },
    (req, res) => {
      void this.handle(req, res).catch(() => {
        res.destroy()
        if (this.state !== 'active') this.reject()
      })
    }
  )
  private address = ''
  private state: 'new' | 'hello' | 'active' | 'closed' = 'new'
  private serial: Promise<unknown> = Promise.resolve()
  private pending = 0
  private readonly done = new Set<unknown>()
  private readonly executed = new Map<string, Packet>()
  private activate?: () => void

  // fail 只在握手失败时调用。
  constructor(host: Host, files: WorkFiles, identity: Identity, fail: () => void, dispatch?: Dispatch) {
    this.host = host
    this.files = files
    this.identity = identity
    this.fail = fail
    this.dispatch = dispatch
  }
  async listen() {
    this.server.listen(0, '127.0.0.1')
    await once(this.server, 'listening')
    const address = this.server.address()
    if (!address || typeof address === 'string' || this.state === 'closed') {
      this.close()
      throw Error()
    }
    this.address = '127.0.0.1:' + address.port
    return JSON.stringify({ url: 'http://' + this.address + this.route, challenge: this.challenge })
  }
  onReady(send: () => void) {
    this.activate = send
  }
  private reject() {
    if (this.state === 'closed') return
    this.close()
    this.fail()
  }
  close() {
    this.state = 'closed'
    this.activate = undefined
    this.server.close()
    this.server.closeAllConnections()
  }
  // 完成事件应当对应一次转发。对不上时只记入诊断，结果仍以工作机给智能体的答复为准。
  // 同一编号可以包含多次操作，例如编辑会先读取再写入。
  confirm(name: string, id: unknown) {
    const tool = safeTool(name)
    const trace = this.host.trace?.()
    if (this.done.has(id)) trace?.step?.('completed', { tool })
    else
      trace?.warn('TOOL_RECEIPT_MISSING', {
        stage: 'tool',
        tool,
        toolPhase: 'missing',
        toolReason: 'missing_receipt',
        confirmed: false
      })
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    if (
      req.headersDistinct.host?.length !== 1 ||
      req.headers.host !== this.address ||
      (req.headers.origin !== undefined && req.headers.origin !== 'http://' + this.address)
    )
      return res.writeHead(403).end()
    if (req.url !== this.route) return res.writeHead(404).end()
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json')
      return res.writeHead(400).end()
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of req) {
      if ((bytes += chunk.length) > requestLimit) throw Error()
      chunks.push(chunk)
    }
    const packet: unknown = JSON.parse(
      new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks))
    )
    if (!record(packet) || this.state === 'closed') throw Error()
    const reply = (body: Packet) =>
      res
        .writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(JSON.stringify(body))
    if (this.state === 'new') {
      if (
        packet.type !== 'hello' ||
        packet.challenge !== this.challenge ||
        packet.version !== this.identity.version ||
        JSON.stringify(packet.hashes) !== JSON.stringify(this.identity.hashes) ||
        Object.keys(packet).length !== 4
      )
        throw Error()
      this.state = 'hello'
      return reply({
        ready: this.readyToken,
        workspace: this.host.workspace,
        windows: this.host.windows
      })
    }
    if (this.state === 'hello') {
      if (
        packet.type !== 'ready' ||
        packet.ready !== this.readyToken ||
        !this.activate ||
        Object.keys(packet).length !== 2
      )
        throw Error()
      this.state = 'active'
      this.activate()
      this.activate = undefined
      return reply({ ok: true })
    }
    reply(await this.call(packet, () => res.destroyed))
  }
  private call({ type, name, id, op, args }: Packet, gone: () => boolean): Promise<Packet> | Packet {
    const background = !this.dispatch && name === 'shell' && op === 'deny-background'
    if (
      type !== 'call' ||
      typeof name !== 'string' ||
      typeof op !== 'string' ||
      (!background && (this.dispatch ? op !== 'dsh' : cursorOps.get(name) !== op)) ||
      !record(args)
    )
      return error('Invalid workstation request.')
    if (this.pending >= 80) return error('Too many pending workstation requests.')
    const tool = safeTool(name)
    const denied = (toolReason: string) => {
      const trace = this.host.trace?.()
      trace?.step?.('denied', { tool, reason: toolReason })
      trace?.warn('TOOL_DENIED', { stage: 'tool', tool, toolPhase: 'denied', toolReason })
    }
    // Cursor 重连后可能用原编号再次请求同一修改。已经执行过的返回原结果，不执行第二次。
    const key =
      !this.dispatch && modifies.has(name) && typeof id === 'string' && id.trim()
        ? createHash('sha256')
            .update(JSON.stringify([id, op, args]))
            .digest('hex')
        : ''
    this.pending++
    const run = this.serial.then(async () => {
      // 智能体已放弃等待的请求不再交给工作机。
      if (this.state !== 'active' || gone()) return error('This turn has ended.')
      const previous = this.executed.get(key)
      if (previous) return previous
      let result: Packet
      let unknown = false
      try {
        result = background
          ? { error: 'rejected' }
          : await (this.dispatch ? this.dispatch(this.files, name, args) : this.files.run(op, args))
      } catch (e) {
        unknown = e instanceof Error && e.message === unknownResult
        result = error(unknown ? unknownResult : 'Workstation operation failed or cancelled.')
      }
      if (key && (unknown || !result.error)) this.executed.set(key, result)
      if (background) denied('blocked_background')
      else if (this.dispatch && result.error === 'rejected') denied('rejected')
      this.done.add(id)
      return result
    })
    this.serial = run
    return run.finally(() => this.pending--)
  }
}
