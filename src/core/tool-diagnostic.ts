import type { Diagnostic, DiagnosticStep } from '../protocol.ts'
import type { CommandEvent } from './api.ts'
import type { Details, Trace } from './diagnostics.ts'
import { isWorkOp } from './work-op-names.ts'
import { reasonLabel } from '../diagnostic-reasons.ts'

// 任何工具报告都必须按字段重建。包括从旧版本、本地文件或 CLI 收到的内容。
const names = new Set(
  (
    'read write delete ls grep search shell fs.read fs.write fs.delete fs.list webSearch webFetch other mcp edit ' +
    'list_files read_file write_file run_command list_dir glob_path grep_content edit_file delete_file apply_patch ' +
    'fs/readFile fs/readDirectory fs/getMetadata fs/getMetadataBatch fs/canonicalize fs/writeFile fs/createDirectory fs/remove process/start environmentConfig/read'
  ).split(' ')
)
const connections = new Set(['reconnecting', 'reconnected', 'retrying', 'resuming'])
const phases = new Set([
  ...connections,
  ...'requested sent approval approved denied running received failed started completed missing invalid timeout cancelled'.split(
    ' '
  )
])
const workErrors = new Set(
  'file_not_found permission_denied invalid_file conflict rejected cancelled invalid_request failed'.split(
    ' '
  )
)
export const maxSteps = 10
export const safeTool = (name: unknown) => (typeof name === 'string' && names.has(name) ? name : 'other')
const time = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 86400000
const sequence = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= 1000000
const exitCode = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && Math.abs(v) <= 4294967295

export function toolFields(r: Diagnostic): Details {
  const out: Details = {}
  if (typeof r.fullAccess === 'boolean') out.fullAccess = r.fullAccess
  if (r.tool) out.tool = safeTool(r.tool)
  if (r.toolPhase && phases.has(r.toolPhase)) out.toolPhase = r.toolPhase
  if (reasonLabel(r.toolReason)) out.toolReason = r.toolReason
  if (r.connection && connections.has(r.connection)) out.connection = r.connection
  if (time(r.toolMs)) out.toolMs = r.toolMs
  if (sequence(r.toolSeq)) out.toolSeq = r.toolSeq
  if (exitCode(r.toolExit)) out.toolExit = r.toolExit
  if (Array.isArray(r.steps)) {
    const steps: DiagnosticStep[] = []
    for (const row of r.steps.slice(-maxSteps)) {
      if (
        !row ||
        typeof row !== 'object' ||
        Array.isArray(row) ||
        !time(row.ms) ||
        !phases.has(row.phase)
      )
        continue
      const step: DiagnosticStep = { ms: row.ms, phase: row.phase }
      if (row.tool) step.tool = safeTool(row.tool)
      if (sequence(row.seq)) step.seq = row.seq
      if (reasonLabel(row.reason)) step.reason = row.reason
      if (exitCode(row.exit)) step.exit = row.exit
      steps.push(step)
    }
    if (steps.length) out.steps = steps
  }
  return out
}

export type Outcome = { reason?: string; exit?: number }
// 只解析协议规定的 JSON 及工作机生成的首行。文件内容、命令输出不能充当诊断字段。
function workReason(detail: unknown) {
  return typeof detail === 'string' &&
    (workErrors.has(detail) ||
      detail === 'approval_timeout' ||
      detail === 'command_timeout' ||
      detail === 'executor_error')
    ? detail
    : 'failed'
}
export function toolOutcome(tool: string, output: string, error: boolean, detail?: unknown): Outcome {
  if (error) return { reason: workReason(detail) }
  if (isWorkOp(tool)) {
    let result
    try {
      result = JSON.parse(output)
    } catch {
      return { reason: 'invalid_response' }
    }
    if (!result || typeof result !== 'object' || Array.isArray(result))
      return { reason: 'invalid_response' }
    if (result.error !== undefined) return { reason: workReason(result.detail ?? result.error) }
    if (tool === 'shell') return commandOutcome(result.exitCode)
  } else if (tool === 'run_command') {
    const match = /^退出码 (-?\d{1,10})\n/.exec(output)
    if (match) return commandOutcome(Number(match[1]))
  }
  return {}
}
function commandOutcome(exit: unknown): Outcome {
  return exitCode(exit)
    ? { exit, ...(exit !== 0 && { reason: 'command_exit' }) }
    : { reason: 'invalid_response' }
}
export function recordCommand(trace: Trace | undefined, e: CommandEvent) {
  if (!trace) return
  const exit = e.exitCode
  const phase =
    e.status === 'inProgress'
      ? 'running'
      : e.status === 'declined'
        ? 'denied'
        : e.status === 'failed' || (exit !== undefined && exit !== 0)
          ? 'failed'
          : 'completed'
  const reason =
    phase === 'denied'
      ? 'rejected'
      : phase === 'failed'
        ? exit
          ? 'command_exit'
          : 'executor_error'
        : undefined
  trace.step?.(phase, { tool: 'shell', reason, exit })
  if (reason)
    trace.warn(phase === 'denied' ? 'TOOL_DENIED' : 'TOOL_FAILED', {
      stage: 'tool',
      tool: 'shell',
      toolPhase: phase,
      toolReason: reason,
      toolExit: exit,
      toolMs: e.durationMs
    })
}

// Codex 的 exec-server 支持并行子任务。RPC 编号只在本轮内存中关联。
// 进程启动响应和命令退出是两个事件，不能将启动成功当作命令成功。
type Rpc = { tool: string; seq: number; start: number }
const active = new WeakMap<Trace, Map<string | number, Rpc>>()
export function executorPacket(trace: Trace | undefined, packet: unknown, request: boolean) {
  if (!trace || !packet || typeof packet !== 'object') return
  const { id, method, error, result } = packet as Record<string, unknown>
  if (typeof id !== 'string' && typeof id !== 'number') return
  let calls = active.get(trace)
  if (request) {
    if (
      typeof method !== 'string' ||
      (!method.startsWith('fs/') && method !== 'process/start' && method !== 'environmentConfig/read')
    )
      return
    const tool = safeTool(method)
    if (!calls) active.set(trace, (calls = new Map()))
    if (calls.has(id) || calls.size >= 256) {
      trace.warn('TOOL_SEQUENCE', {
        stage: 'exec',
        tool,
        toolPhase: 'invalid',
        toolReason: calls.has(id) ? 'duplicate_call' : 'limit_exceeded',
        confirmed: false
      })
      return
    }
    const seq = trace.nextTool()
    calls.set(id, { tool, seq, start: Date.now() })
    trace.step('requested', { tool, seq })
    return
  }
  const call = calls?.get(id)
  if (!call || method !== undefined) return
  calls?.delete(id)
  const { tool, seq, start } = call
  const code = (error as { code?: unknown } | null)?.code
  const list = (result as { results?: unknown } | null)?.results
  const blocked =
    code === -32001 ||
    code === -32004 ||
    (tool === 'fs/getMetadataBatch' &&
      Array.isArray(list) &&
      list.some((row) => row?.Err?.code === -32004))
  const reason = blocked ? 'permission_denied' : error ? 'executor_error' : undefined
  const phase = blocked ? 'denied' : error ? 'failed' : 'received'
  trace.step(phase, { tool, seq, reason })
  if (reason)
    trace.warn(blocked ? 'TOOL_DENIED' : 'TOOL_FAILED', {
      stage: 'exec',
      tool,
      toolSeq: seq,
      toolPhase: phase,
      toolReason: reason,
      toolMs: Date.now() - start,
      confirmed: true
    })
}

// 当轮序号不使用上游调用 ID。中心串行下发的工具和工作机按相同顺序独立计数。
export function beginTool(trace: Trace | undefined, name: string, phase: 'sent' | 'requested') {
  if (!trace) return
  const tool = safeTool(name)
  const seq = trace.nextTool?.()
  const start = Date.now()
  trace.step?.(phase, { tool, seq })
  trace.note({ stage: 'tool', last: 'tool', tool, toolSeq: seq, toolPhase: phase, confirmed: false })
  return (outcome: Outcome, received = true) => {
    const { reason, exit } = outcome
    const phase = !received
      ? 'missing'
      : reason === 'rejected' || reason === 'approval_timeout'
        ? 'denied'
        : reason === 'cancelled'
          ? 'cancelled'
          : reason
            ? 'failed'
            : 'received'
    trace.step?.(phase, { tool, seq, reason, exit })
    const details: Details = {
      stage: 'tool',
      tool,
      toolSeq: seq,
      toolPhase: phase,
      toolReason: reason,
      toolMs: Date.now() - start,
      toolExit: exit,
      confirmed: received
    }
    if (reason) trace.warn(phase === 'denied' ? 'TOOL_DENIED' : 'TOOL_FAILED', details)
    trace.note({
      stage: 'stream',
      tool: undefined,
      toolPhase: undefined,
      toolSeq: undefined,
      confirmed: undefined
    })
  }
}
