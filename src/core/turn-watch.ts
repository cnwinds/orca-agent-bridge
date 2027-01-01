import type { ResponseWaitEvent } from './api.ts'
import { ResponseClock } from './response-wait.ts'

export const idleMs = 15 * 60_000
// 最长 90 秒审批、120 秒命令，另留出传输、进程清理和 MCP 返回结果的时间。
const commandReplyMs = 230_000
export const mcpToolTimeoutMs = commandReplyMs + 10_000
export const idleMessage = '连续 15 分钟无有效进展，已超时结束本次会话。'
export const toolTimeoutMessage = '工作机工具响应超时，已结束本次会话。'

// 每轮独立计时。工作机串行执行工具，等审批和结果时只用单次工具的响应期限。
export class TurnWatch {
  private timer?: NodeJS.Timeout
  private state: 'model' | 'tool' | 'closed' = 'model'
  private readonly expire: (stage: 'model' | 'tool') => void
  private readonly response?: ResponseClock

  constructor(expire: (stage: 'model' | 'tool') => void, emit?: (event: ResponseWaitEvent) => void) {
    this.expire = expire
    if (emit) this.response = new ResponseClock(emit)
    this.progress()
  }

  private arm(ms: number) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      const stage = this.state
      if (stage === 'closed') return
      this.close()
      this.expire(stage)
    }, ms)
  }

  progress() {
    if (this.state !== 'model') return
    this.arm(idleMs)
    this.response?.progress()
  }

  // 重试和恢复只更新提示，不延长模型或工具的期限。
  retry(attempt?: number, maxAttempts?: number) {
    if (this.state === 'model') this.response?.retry(attempt, maxAttempts)
  }

  retryEnd() {
    if (this.state === 'model') this.response?.recovered()
  }

  tool(name: string) {
    if (this.state !== 'model') return
    this.state = 'tool'
    this.response?.pause()
    this.arm(name === 'shell' || name === 'run_command' ? commandReplyMs : 185_000)
  }

  result() {
    if (this.state !== 'tool') return
    this.state = 'model'
    this.progress()
  }

  close() {
    this.state = 'closed'
    clearTimeout(this.timer)
    this.response?.pause()
  }
}
