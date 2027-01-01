// 每个中心实例独立统计。读取实际会话状态，避免在断线、取消、异步启动时漏减计数。
export class Maintenance {
  private links = new Set<ReadonlyMap<string, { readonly busy: boolean }>>()
  private owner?: string
  private expiry?: NodeJS.Timeout
  private sealed = false

  register(sessions: ReadonlyMap<string, { readonly busy: boolean }>) {
    this.links.add(sessions)
    return () => this.links.delete(sessions)
  }
  get draining() {
    return this.owner !== undefined
  }
  status() {
    let sessions = 0
    let busy = 0
    for (const link of this.links) {
      sessions += link.size
      for (const session of link.values()) if (session.busy) ++busy
    }
    return { sessions, busy, draining: this.draining }
  }
  // 只有同一个本机管理进程可以续期或提交。等待期间进程意外退出，自动恢复接单。
  begin(owner = 'local') {
    if ((this.owner && this.owner !== owner) || this.sealed) return false
    this.owner = owner
    this.renew(30_000)
    return true
  }
  seal(owner: string) {
    if (this.owner !== owner || this.sealed || this.status().busy) return false
    this.sealed = true
    this.renew(5 * 60_000)
    return true
  }
  cancel(owner = 'local') {
    if (this.owner !== owner) return false
    clearTimeout(this.expiry)
    this.owner = undefined
    this.sealed = false
    return true
  }
  private renew(ms: number) {
    clearTimeout(this.expiry)
    const owner = this.owner
    this.expiry = setTimeout(() => this.cancel(owner), ms)
    this.expiry.unref()
  }
}
