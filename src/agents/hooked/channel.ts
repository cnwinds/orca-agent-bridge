import { randomBytes, createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { posix, win32 } from 'node:path'
import { isWorkOp } from '../../core/work-ops.ts'
import { safeTool } from '../../core/tool-diagnostic.ts'
import { fault, type Fault } from '../../core/diagnostics.ts'
import { record, type Packet, type Host } from '../process-chat.ts'

export type Identity = { version: string; hashes: Record<string, string> }
export type Dispatch = (files: WorkFiles, name: string, args: Packet) => Promise<Packet>
type Receipt = { name: string; id: string; localDenial: boolean }
const cursorOps = new Map([
  ['read', 'fs.read'],
  ['write', 'fs.write'],
  ['ls', 'fs.list'],
  ['grep', 'search'],
  ['delete', 'fs.delete'],
  ['shell', 'shell']
])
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

// 每轮新建回环地址。握手和就绪分开，只有预加载完成且确认了本轮挑战才能发送用户消息。
export class HookChannel {
  private readonly route = '/' + nonce()
  private readonly challenge = nonce()
  private readonly readyToken = nonce()
  private readonly identity: Identity
  private readonly files: WorkFiles
  private readonly host: Host
  private readonly fail: (reason?: Fault) => void
  private readonly dispatch?: Dispatch
  private readonly activity?: () => void
  // 仅限制本机通道未读完的原始 HTTP 请求头和请求体接收，不限制工具执行或会话响应时长。
  private readonly server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000 },
    (req, res) => {
      void this.handle(req, res).catch(() => {
        res.destroy()
        this.reject()
      })
    }
  )
  private address = ''
  private state: 'new' | 'hello' | 'active' | 'closed' = 'new'
  private serial: Promise<void> = Promise.resolve()
  private pending = 0
  private readonly receipts: Receipt[] = []
  private readonly calls = new Set<string>()
  private readonly waiting = new Set<string>()
  private activate?: () => void

  constructor(
    host: Host,
    files: WorkFiles,
    identity: Identity,
    fail: (reason?: Fault) => void,
    dispatch?: Dispatch,
    activity?: () => void
  ) {
    this.host = host
    this.files = files
    this.identity = identity
    this.fail = fail
    this.dispatch = dispatch
    this.activity = activity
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
  get hasCursorCalls() {
    return this.calls.size > 0
  }
  replayed(tool: string) {
    const trace = this.host.trace?.()
    trace?.step?.('completed', { tool, reason: 'duplicate_completion' })
    trace?.warn('CURSOR_REPLAY_IGNORED', {
      stage: 'tool',
      tool,
      toolPhase: 'completed',
      toolReason: 'duplicate_completion',
      canContinue: true
    })
  }
  private reject(reason?: Fault) {
    if (this.state === 'closed') return
    this.close()
    this.fail(reason)
  }
  close() {
    this.state = 'closed'
    this.activate = undefined
    this.server.close()
    this.server.closeAllConnections()
  }
  // 每个完成事件必须有独立的转发记录，不能复用前一次工具的成功结果。
  consume(names: readonly string[], id?: string, rejected = false) {
    const i = this.receipts.findIndex((r) => names.includes(r.name) && (!id || r.id === id))
    const tool = safeTool(names[0])
    if (i < 0) {
      const toolReason =
        id && this.waiting.has(id)
          ? 'pending_receipt'
          : this.receipts.some((r) => r.id === id)
            ? 'receipt_mismatch'
            : 'missing_receipt'
      throw fault('TOOL_RECEIPT_MISSING', {
        stage: 'tool',
        tool,
        toolPhase: 'missing',
        toolReason,
        confirmed: false
      })
    }
    // 本地拒绝只能与明确的拒绝配对，绝不能作为工作机成功执行的证明。
    if (this.receipts[i].localDenial && !rejected)
      throw fault('TOOL_SEQUENCE', {
        stage: 'tool',
        tool,
        toolPhase: 'invalid',
        toolReason: 'receipt_mismatch',
        confirmed: false
      })
    this.receipts.splice(i, 1)
    this.host.trace?.()?.step?.('completed', { tool })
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
    const { type, name, id, op, args } = packet
    const background =
      !this.dispatch &&
      name === 'shell' &&
      op === 'deny-background' &&
      record(args) &&
      !Object.keys(args).length
    if (
      type !== 'call' ||
      typeof name !== 'string' ||
      name.length > 80 ||
      typeof id !== 'string' ||
      id.length > 512 ||
      typeof op !== 'string' ||
      (!background && (this.dispatch ? op !== 'dsh' : cursorOps.get(name) !== op)) ||
      !record(args) ||
      Object.keys(packet).length !== 5 ||
      ++this.pending > 80
    )
      throw Error()
    // 回环请求可能早于 stdout 的工具事件。入队前占用编号，消费回执后也不能重用。
    const tool = safeTool(name)
    if (!id.trim() || this.calls.has(id)) {
      const details = {
        stage: 'tool',
        tool,
        toolReason: !id.trim() ? 'invalid_id' : 'duplicate_call',
        toolPhase: 'invalid',
        confirmed: false
      }
      if (!this.dispatch)
        return this.reject(fault(!id.trim() ? 'TOOL_SEQUENCE' : 'CURSOR_RETRY_BLOCKED', details))
      this.host.trace?.()?.warn('TOOL_SEQUENCE', details)
    }
    this.calls.add(id)
    this.waiting.add(id)
    this.activity?.()
    res.once('close', () => {
      if (!res.writableFinished) this.reject()
    })
    this.serial = this.serial.then(async () => {
      if (this.state !== 'active' || res.destroyed) return
      let result: Packet
      try {
        result = background
          ? { error: 'rejected' }
          : await (this.dispatch ? this.dispatch(this.files, name, args) : this.files.run(op, args))
      } catch {
        result = error('Workstation operation failed or cancelled.')
      }
      if (this.state !== 'active') return
      this.waiting.delete(id)
      if (background || (this.dispatch && result.error === 'rejected')) {
        const trace = this.host.trace?.()
        const toolReason = background ? 'blocked_background' : 'rejected'
        trace?.step?.('denied', { tool, reason: toolReason })
        trace?.warn('TOOL_DENIED', {
          stage: 'tool',
          tool,
          toolPhase: 'denied',
          toolReason,
          ...(background && { stoppedBy: 'policy', confirmed: false })
        })
      }
      this.receipts.push({ name, id, localDenial: background })
      this.pending--
      reply(result)
    })
    await this.serial
  }
}
