import type { ResponseWaitEvent } from './api.ts'
import { ResponseClock } from './response-wait.ts'

export const codexIdleMs = 10 * 60_000
export const idleMs = 15 * 60_000
export const idleMessage = '连续 15 分钟未收到会话活动，已超时结束本次会话。'
// 传给 CLI 的单次 MCP 调用时限，不能用它关闭会话。
export const mcpToolTimeoutMs = 240_000

// 每轮只有一个空闲期限。任何归属本轮的事件都续时，是否向用户展示另行判断。
export class TurnWatch {
  private timer?: NodeJS.Timeout
  private state: 'model' | 'tool' | 'closed' = 'model'
  private readonly expire: (stage: 'model' | 'tool') => void
  private readonly response?: ResponseClock
  private readonly duration: number

  constructor(
    expire: (stage: 'model' | 'tool') => void,
    emit?: (event: ResponseWaitEvent) => void,
    duration = idleMs
  ) {
    this.expire = expire
    this.duration = duration
    if (emit) this.response = new ResponseClock(emit)
    this.progress()
  }

  activity() {
    if (this.state === 'closed') return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      const stage = this.state
      if (stage === 'closed') return
      this.close()
      this.expire(stage)
    }, this.duration)
  }

  progress() {
    this.activity()
    if (this.state === 'model') this.response?.progress()
  }

  retry(attempt?: number, maxAttempts?: number) {
    this.activity()
    if (this.state === 'model') this.response?.retry(attempt, maxAttempts)
  }

  retryEnd() {
    this.activity()
    if (this.state === 'model') this.response?.recovered()
  }

  tool() {
    if (this.state === 'closed') return
    this.state = 'tool'
    this.activity()
    this.response?.pause()
  }

  result() {
    if (this.state === 'closed') return
    this.state = 'model'
    this.progress()
  }

  close() {
    this.state = 'closed'
    clearTimeout(this.timer)
    this.response?.pause()
  }
}
