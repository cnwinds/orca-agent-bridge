import type { ResponseWaitEvent } from './api.ts'

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

// 只保留能单独核实的数值。次数未知仍可根据明确事件显示重试。
export function retryCounts(attempt: unknown, max: unknown): [number?, number?] {
  if (!count(attempt)) return []
  if (!count(max)) return [attempt]
  return max >= attempt ? [attempt, max] : []
}

// Codex 部分重试和握手成功只写入本进程 stderr。只识别当前采样重试和带线程、
// 轮次的 Responses WebSocket 握手。启动时的预连接没有轮次，不能用来结束重试。
const header = /^\d{4}-\d\d-\d\dT[\d:.]+Z\s+(WARN|INFO)\s+(.+?)\r?$/
const turnScope =
  /^turn\{otel\.name="session_task\.turn" thread\.id=([\w-]{1,128}) turn\.id=([\w-]{1,128})(?: [^{}]*)?\}:\s*(.+)$/
const retryLine =
  /^codex_core::responses_retry:\s+retrying response stream\s+turn_id=([\w-]{1,128})\s+request=Sampling(?:\s+retries=(\d+))?(?:\s+max_retries=(\d+))?(?=\s|$)/
const connectedLine =
  'responses_websocket.connect{transport="responses_websocket" api.path="/responses"}: codex_api::endpoint::responses_websocket: successfully connected to Responses WebSocket status=101'

export function retryReader(
  report: (turn: string, attempt?: number, max?: number) => void,
  connected?: (thread: string, turn: string) => void
) {
  let prefix = ''
  return (chunk: string) => {
    let pos = 0
    while (pos < chunk.length) {
      const end = chunk.indexOf('\n', pos)
      const limit = Math.min(end < 0 ? chunk.length : end, pos + 1024 - prefix.length)
      prefix += chunk.slice(pos, limit)
      if (end < 0) return
      const line = header.exec(prefix.replace(/\x1b\[[0-9;]*m/g, ''))
      prefix = ''
      pos = end + 1
      if (!line) continue
      const scope = turnScope.exec(line[2])
      if (line[1] === 'INFO') {
        if (scope?.[3] === connectedLine) connected?.(scope[1], scope[2])
        continue
      }
      const match = retryLine.exec(scope?.[3] ?? line[2])
      if (match && (!scope || scope[2] === match[1]))
        report(match[1], ...retryCounts(Number(match[2]), Number(match[3])))
    }
  }
}

// 每轮独立，只在状态变化时通知工作机。
export class ResponseClock {
  private timer?: NodeJS.Timeout
  private since?: number
  private sequence = 0
  private showing = false
  private retrying?: { attempt?: number; maxAttempts?: number }

  private readonly emit: (event: ResponseWaitEvent) => void
  constructor(emit: (event: ResponseWaitEvent) => void) {
    this.emit = emit
  }

  progress() {
    this.pause()
    this.since = performance.now()
    const timer = setTimeout(() => {
      if (this.timer !== timer || this.since === undefined) return
      this.timer = undefined
      this.showing = true
      this.emit({
        type: 'responseWait',
        sequence: ++this.sequence,
        phase: 'waiting',
        elapsedSeconds: Math.max(15, this.elapsed())
      })
    }, 15_000)
    this.timer = timer
    timer.unref()
  }

  private elapsed() {
    return Math.max(0, Math.floor((performance.now() - this.since!) / 1000))
  }

  retry(current?: number, limit?: number) {
    if (this.since === undefined) return
    const [attempt, maxAttempts] = retryCounts(current, limit)
    const prev = this.retrying
    // 只合并完全相同的通知。新通知缺少的字段不能从上次重试继承。
    if (prev && attempt === prev.attempt && maxAttempts === prev.maxAttempts) return
    this.retrying = {
      ...(attempt !== undefined && { attempt }),
      ...(maxAttempts !== undefined && { maxAttempts })
    }
    // 同一段重试只等一次。期间收到的新次数覆盖旧值，不往后推迟显示。
    if (prev) {
      if (!this.timer) this.showRetry()
      return
    }
    clearTimeout(this.timer)
    const timer = setTimeout(() => {
      if (this.timer !== timer) return
      this.timer = undefined
      this.showRetry()
    }, 2000)
    this.timer = timer
    timer.unref()
  }

  private showRetry() {
    this.showing = true
    this.emit({
      type: 'responseWait',
      sequence: ++this.sequence,
      phase: 'retrying',
      elapsedSeconds: this.elapsed(),
      ...this.retrying
    })
  }

  recovered() {
    if (this.retrying) this.progress()
  }

  pause() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.since = undefined
    this.retrying = undefined
    if (!this.showing) return
    this.showing = false
    this.emit({ type: 'responseWait', sequence: ++this.sequence, phase: 'cleared' })
  }
}

// 一轮内的等待提示。工具执行和等待审批时暂停。只影响显示，不会结束本轮或会话。
export class TurnWait {
  private state: 'model' | 'tool' | 'closed' = 'model'
  private readonly clock?: ResponseClock

  constructor(emit?: (event: ResponseWaitEvent) => void) {
    if (emit) this.clock = new ResponseClock(emit)
    this.progress()
  }

  progress() {
    if (this.state === 'model') this.clock?.progress()
  }

  retry(attempt?: number, maxAttempts?: number) {
    if (this.state === 'model') this.clock?.retry(attempt, maxAttempts)
  }

  retryEnd() {
    if (this.state === 'model') this.clock?.recovered()
  }

  tool() {
    if (this.state === 'closed') return
    this.state = 'tool'
    this.clock?.pause()
  }

  result() {
    if (this.state === 'closed') return
    this.state = 'model'
    this.progress()
  }

  close() {
    this.state = 'closed'
    this.clock?.pause()
  }
}
