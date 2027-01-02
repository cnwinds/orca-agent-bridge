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

// Codex 有些流重试只写入本进程 stderr，没有对应的 app-server 错误通知。
// 仅识别带轮次的 Sampling 重试。错误正文、地址、请求和线程信息都不进入事件。
const retryLine =
  /^\d{4}-\d\d-\d\dT[\d:.]+Z\s+WARN\s+codex_core::responses_retry:\s+retrying response stream\s+turn_id=([a-zA-Z0-9_-]{1,128})\s+request=Sampling(?:\s+retries=(\d+))?(?:\s+max_retries=(\d+))?(?=\s|$)/

// 其他带轮次的结构化日志（例如压缩重试）只续时，不推断用户可见的重试次数。
const activityLine =
  /^\d{4}-\d\d-\d\dT[\d:.]+Z\s+(?:TRACE|DEBUG|INFO|WARN|ERROR)\s+codex[_a-z0-9:]+:.*?\bturn[_.]id="?([a-zA-Z0-9_-]{1,128})"?(?=\s|[}:,]|$)/

export function retryReader(
  report: (turn: string, attempt?: number, max?: number) => void,
  activity?: (turn: string) => void
) {
  let prefix = ''
  return (chunk: string) => {
    let pos = 0
    while (pos < chunk.length) {
      const end = chunk.indexOf('\n', pos)
      const limit = Math.min(end < 0 ? chunk.length : end, pos + 1024 - prefix.length)
      prefix += chunk.slice(pos, limit)
      if (end < 0) return
      const line = prefix.replace(/\x1b\[[0-9;]*m/g, '')
      const match = retryLine.exec(line)
      prefix = ''
      pos = end + 1
      if (match) report(match[1], ...retryCounts(Number(match[2]), Number(match[3])))
      else if (activity) {
        const scoped = activityLine.exec(line)
        if (scoped) activity(scoped[1])
      }
    }
  }
}

// 每轮独立。只在状态变化时通知工作机，显示计时独立于会话的空闲看门狗。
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
    clearTimeout(this.timer)
    this.timer = undefined
    this.retrying = {
      ...(attempt !== undefined && { attempt }),
      ...(maxAttempts !== undefined && { maxAttempts })
    }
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
