import { createHash, randomUUID } from 'node:crypto'
import { agentNames, providerIds, type Provider } from '../protocol.ts'
import type { Peer } from './peer.ts'
import { isRelay, safeEffort, type BridgeModel } from './models.ts'
import type { CenterClient } from './client.ts'
import type { Link } from './transport.ts'
import type { Usage } from './usage.ts'
import type { Counts } from './meter.ts'
import { denied } from './access.ts'
import {
  Fault,
  knownCode,
  messages,
  preparationCodes,
  validRef,
  type Code,
  type Trace,
  type Diagnostics
} from './diagnostics.ts'
import { safeTool } from './tool-diagnostic.ts'

type Packet = Record<string, unknown>
type Entry = { id: string; name: string; agent: Provider; row: BridgeModel; upstream: CenterClient }
const wire = (id: string) => 'relay/' + id.slice(6)
const local = (model: string) => 'relay-' + model.slice(6)

// 可选项只来自明确开放再分享的上游直连目录。备注仅用于中转端自己的面板。
export class RelayDirectory {
  private routes = new Map<string, Entry>()
  private sessions = new Set<RelaySession>()
  refresh(peers: Peer[], title: (peer: Peer) => string) {
    const next = new Map<string, Entry>()
    for (const peer of peers) {
      if (!peer.center || !peer.view.canRelay || !peer.center.concurrent) continue
      for (const agent of providerIds) {
        for (const row of peer.windows[agent]?.data ?? []) {
          if (isRelay(row.model) || !peer.offers(agent, row.model)) continue
          const id =
            'relay-' +
            createHash('sha256').update([peer.source, agent, row.model].join('\n')).digest('hex')
          const name = [title(peer), agentNames[agent], row.displayName].join(' · ')
          next.set(id, { id, name, agent, row, upstream: peer.center })
        }
      }
    }
    const changed =
      next.size !== this.routes.size ||
      [...next].some(([id, e]) => {
        const prev = this.routes.get(id)
        return (
          !prev ||
          prev.upstream !== e.upstream ||
          prev.name !== e.name ||
          JSON.stringify(prev.row) !== JSON.stringify(e.row)
        )
      })
    this.routes = next
    if (changed) for (const session of [...this.sessions]) session.check()
    return changed
  }
  models() {
    return Array.from(this.routes.values(), ({ id, name }) => ({ id, name }))
  }
  has(id: string) {
    return this.routes.has(id)
  }
  list(link: Link, agent: Provider): BridgeModel[] {
    return (link.relays ?? []).flatMap((id) => {
      const item = this.routes.get(id)
      if (!item || item.agent !== agent || link.revoked) return []
      return [
        {
          ...item.row,
          model: wire(id),
          isDefault: false,
          displayName: '中转 ' + id.slice(6, 12) + ' · ' + item.row.displayName
        }
      ]
    })
  }
  start(
    link: Link,
    agent: Provider,
    model: string,
    sid: string,
    start: Packet,
    usage: Usage | undefined,
    discard: () => void,
    diagnostics?: Diagnostics,
    trace?: Trace
  ) {
    const id = local(model)
    const entry = this.routes.get(id)
    if (
      !isRelay(model) ||
      !entry ||
      entry.agent !== agent ||
      start.relayed ||
      start.fullAccess ||
      start.nativeControls !== true
    )
      throw Error(denied)
    const allowed = () =>
      !link.revoked && !!link.relays?.includes(id) && this.routes.get(id)?.upstream === entry.upstream
    if (!allowed()) throw Error(denied)
    const session = new RelaySession(
      entry,
      link,
      sid,
      usage,
      allowed,
      () => {
        this.sessions.delete(session)
        discard()
      },
      diagnostics,
      trace
    )
    this.sessions.add(session)
    try {
      session.start(start)
    } catch (e) {
      session.stop()
      throw e
    }
    return session
  }
}

// 只转发已绑定的会话消息。目录、历史删除、更新与用量查询始终在各自的连接上结束。
export class RelaySession {
  private diagnostics?: Diagnostics
  private trace?: Trace
  private ref?: string
  private upstream?: ReturnType<CenterClient['forward']>
  private phase: 'opening' | 'ready' | 'checking' | 'busy' | 'closed' = 'opening'
  get busy() {
    return this.phase !== 'ready' && this.phase !== 'closed'
  }
  private checking?: AbortController
  private ticket?: number
  private turns = new Map<string, number>()
  private entry: Entry
  private link: Link
  private sid: string
  private usage?: Usage
  private allowed: () => boolean
  private discard: () => void
  constructor(
    entry: Entry,
    link: Link,
    sid: string,
    usage: Usage | undefined,
    allowed: () => boolean,
    discard: () => void,
    diagnostics?: Diagnostics,
    trace?: Trace
  ) {
    this.diagnostics = diagnostics
    this.trace = trace
    this.entry = entry
    this.link = link
    this.sid = sid
    this.usage = usage
    this.allowed = allowed
    this.discard = discard
  }
  start(packet: Packet) {
    const { agent, row, upstream } = this.entry
    this.ref = validRef(packet.ref) ? packet.ref : undefined
    this.upstream = upstream.forward(agent, (p) => this.reply(p))
    // 不传递工作机给出的线程编号，避免恢复中转机或其他下游的线程。
    this.upstream.send({
      kind: 'start',
      ...(this.ref && { ref: this.ref }),
      relayed: true,
      ...(packet.steer === 1 && { steer: 1 }),
      model: row.model,
      workspace: packet.workspace,
      nativeControls: true,
      fullAccess: false,
      tools: packet.tools === 2 ? 2 : undefined,
      ...(agent === 'codex' ? {} : agent === 'antigravity' ? { agy: true } : { agent })
    })
  }
  check() {
    if (!this.allowed()) this.fail(denied, 'ACCESS_REVOKED')
  }
  disconnected() {
    this.trace?.fail(this.link.revoked ? 'ACCESS_REVOKED' : 'CONNECTION_LOST', { stoppedBy: 'peer' })
    this.stop()
  }
  stop() {
    if (this.phase === 'closed') return
    this.phase = 'closed'
    this.checking?.abort()
    this.finish('interrupted')
    this.upstream?.close()
    this.discard()
  }
  private send(packet: Packet) {
    try {
      this.link.send({ ...packet, sid: this.sid })
    } catch {
      // 连接已断开时由断开事件收尾。
      this.trace?.warn('CONNECTION_LOST', { stage: 'transmit', stoppedBy: 'peer' })
    }
  }
  // 消息没有交给上游时只结束本轮。已经传到上游的图片一并作废。
  private refuse(text: string, code: Code) {
    this.trace?.fail(code, { canContinue: true })
    this.trace = undefined
    this.finish('failure')
    this.phase = 'ready'
    this.send({
      kind: 'event',
      event: { type: 'failure', text },
      ...(this.ref && { diagnostic: { code, ref: this.ref } })
    })
    this.upstream?.send({ kind: 'cancel' })
  }
  fail(text: string, code?: Code) {
    if (this.phase === 'closed') return
    this.trace?.fail(code ?? 'SESSION_FAILED', { canContinue: false })
    this.send({
      kind: 'event',
      event: { type: 'closed', text },
      ...(code && this.ref && { diagnostic: { code, ref: this.ref } })
    })
    this.stop()
  }
  private finish(result: 'complete' | 'failure' | 'interrupted') {
    if (this.ticket) this.usage?.finish(this.ticket, this.link.id, result)
    this.ticket = undefined
  }
  private reply(packet: Packet | null) {
    if (this.phase === 'closed') return
    if (!packet) return this.fail('与上游中心的连接已断开。', 'CONNECTION_LOST')
    if (!this.allowed()) return this.fail('上游已撤回授权。', 'ACCESS_REVOKED')
    if (packet.kind === 'relayUsage') {
      const ticket = typeof packet.round === 'string' && this.turns.get(packet.round)
      const counts = readCounts(packet.counts)
      if (ticket && counts) this.usage?.note(ticket, this.link.id, counts)
      return
    }
    if (packet.kind === 'event' && packet.event && typeof packet.event === 'object') {
      const e = packet.event as Packet
      if (e.type === 'ready') {
        if (this.phase !== 'opening') return
        if (e.model !== this.entry.row.model || e.fullAccess === true)
          return this.fail(denied, 'ACCESS_DENIED')
        this.phase = 'ready'
        this.send({
          kind: 'event',
          event: { type: 'ready', model: wire(this.entry.id), fullAccess: false, effort: e.effort }
        })
        this.trace = undefined
        return
      }
      if (e.type === 'closed') {
        // 只使用同一请求的受信错误码重建提示，不把上游关闭原因原文转发给下游。
        const d = packet.diagnostic as Packet | undefined
        if (this.ref && d?.ref === this.ref && knownCode(d.code) && relayErrors.has(d.code))
          return this.fail('上游中心已结束会话。' + messages[d.code], d.code)
        return this.fail('上游中心已结束会话。')
      }
      if (e.type === 'complete' || e.type === 'failure') {
        if (e.type === 'failure') {
          const d = packet.diagnostic as Packet | undefined
          const code =
            this.ref && d?.ref === this.ref && knownCode(d.code) && relayErrors.has(d.code)
              ? d.code
              : 'REQUEST_FAILED'
          this.trace?.fail(code, { canContinue: true, stoppedBy: 'peer' })
        }
        this.finish(e.type)
        this.phase = 'ready'
        this.send(packet)
        this.trace = undefined
        return
      }
    } else if (packet.kind !== 'agyTool' && packet.kind !== 'exec') return
    if (packet.kind === 'agyTool') this.trace?.step('sent', { tool: safeTool(packet.tool) })
    this.send(packet)
  }
  receive(packet: Packet) {
    if (!this.allowed()) return this.fail(denied, 'ACCESS_REVOKED')
    if (packet.kind === 'steer') {
      if (this.phase === 'busy') this.upstream!.send(packet)
      return
    }
    if (packet.kind === 'prompt') {
      if (this.phase !== 'ready') return this.trace?.warn('PROTOCOL_INVALID')
      this.ref = validRef(packet.ref) ? packet.ref : undefined
      this.trace = this.diagnostics?.begin(
        'center',
        'transmit',
        { agent: this.entry.agent, fullAccess: false, delivered: false },
        this.link.id,
        this.ref
      )
      if (
        (packet.model !== undefined && packet.model !== wire(this.entry.id)) ||
        (packet.effort !== undefined && !safeEffort(packet.effort))
      )
        return this.refuse(denied, 'ACCESS_DENIED')
      const checking = (this.checking = new AbortController())
      void this.prompt(packet, checking)
        .catch((e) => {
          // 已取消的一轮由取消时的答复结束。
          if (!checking.signal.aborted && this.phase !== 'closed')
            this.refuse(
              '中转请求失败。',
              e instanceof Fault && relayErrors.has(e.code) ? e.code : 'REQUEST_FAILED'
            )
        })
        .catch(() => {})
      return
    }
    if (!['result', 'agyResult', 'approve', 'cancel', 'image'].includes(String(packet.kind)))
      return this.trace?.warn('PROTOCOL_INVALID')
    if (packet.kind === 'cancel') this.trace?.fail('CANCELLED', { stoppedBy: 'user' })
    if (packet.kind === 'cancel' && this.phase === 'checking') {
      this.checking?.abort()
      this.upstream!.send({ kind: 'cancel' })
      this.phase = 'ready'
      return this.send({ kind: 'event', event: { type: 'complete', text: '' } })
    }
    this.upstream!.send(packet)
  }
  private async prompt(packet: Packet, checking: AbortController) {
    this.phase = 'checking'
    const { agent, row } = this.entry
    const round = randomUUID()
    if (this.usage?.enabled) {
      const result = await this.usage.admit({
        device: this.link.id,
        agent,
        model: row.model,
        relayed: true,
        effort: typeof packet.effort === 'string' ? packet.effort : (row.defaultReasoningEffort ?? ''),
        signal: checking.signal,
        allowed: this.allowed,
        waiting: (seconds) =>
          this.send({ kind: 'event', event: { type: 'usageWait', seconds, text: '' } })
      })
      if (checking.signal.aborted || !this.allowed()) {
        result.releaseUnsent?.()
        if (!checking.signal.aborted) this.check()
        return
      }
      if (result.error) return this.refuse(result.error, 'POLICY_LIMIT')
      this.ticket = result.id
      if (result.id) {
        this.turns.set(round, result.id)
        if (this.turns.size > 128) this.turns.delete(this.turns.keys().next().value!)
      }
    }
    this.phase = 'busy'
    this.upstream!.send({ ...packet, model: row.model, round, relaySteps: this.usage?.relaySteps })
    this.trace?.note({ delivered: true })
  }
}
const relayErrors = new Set<Code>([
  ...preparationCodes,
  'TOOL_SEQUENCE',
  'TOOL_RECEIPT_MISSING',
  'TOOL_DENIED',
  'TOOL_FAILED',
  'CURSOR_RETRY_BLOCKED',
  'CURSOR_TOOL_UNSUPPORTED',
  'CURSOR_INTERACTION_INVALID',
  'STREAM_INVALID_EVENT',
  'STREAM_INVALID_JSON',
  'STREAM_TOO_LARGE',
  'RESULT_MISSING',
  'PROTOCOL_INVALID',
  'HOOK_REJECTED',
  'MCP_FAILED',
  'AGENT_RPC_FAILED',
  'SESSION_UNCONFIRMED',
  'SESSION_CLOSED',
  'CATALOG_TIMEOUT',
  'CATALOG_INVALID',
  'CATALOG_EMPTY',
  'PROCESS_INPUT',
  'PROCESS_OUTPUT',
  'SESSION_LIMIT',
  'ACCESS_REVOKED',
  'ACCESS_DENIED',
  'AUTH_FAILED',
  'PROVIDER_DENIED',
  'TIMEOUT',
  'CODEX_COMPACTION_TIMEOUT',
  'CENTER_UPDATING',
  'CONNECTION_LOST',
  'CENTER_RUNTIME_FAILED',
  'PROCESS_START',
  'PROCESS_EXITED',
  'MODEL_UNAVAILABLE',
  'USAGE_LIMIT',
  'RATE_LIMIT',
  'POLICY_LIMIT',
  'EXECUTOR_FAILED'
])
export function readCounts(raw: unknown): Counts | undefined {
  if (!raw || typeof raw !== 'object') return
  const value = raw as Counts
  const counts: Counts = { total: 0 }
  for (const key of ['total', 'input', 'cached', 'write', 'output', 'reasoning'] as const) {
    const n = value[key]
    if (n === undefined && key !== 'total') continue
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return
    counts[key] = n
  }
  if (value.aggregate === true) counts.aggregate = true
  return counts.total ? counts : undefined
}
