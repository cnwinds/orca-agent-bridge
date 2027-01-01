import { createHash } from 'node:crypto'
import { initialState, type Provider } from '../protocol.ts'
import { emptyTrust, restoreTrust, type Trust } from './trust.ts'
import type { Link, SecretStore } from './transport.ts'
import type { CenterClient } from './client.ts'
import type { UpdateClient } from '../update/channel.ts'
import type { Sessions } from './sessions.ts'
import type { Windows } from './native-catalog.ts'
import { isRelay } from './models.ts'
import { piDirectory } from '../native/hosted.ts'

export type SavedCenter = {
  id: string
  host: string
  auto: boolean
  alias?: string
  trust?: Trust
  forgetChats?: boolean
}

// 第一份配对继续使用旧钥匙串项。其他项使用本机生成的独立编号，凭据不进偏好或面板。
export class Peer {
  readonly state = initialState()
  readonly view = this.state.client
  readonly id: string
  readonly store: SecretStore
  pin = ''
  source = ''
  auto: boolean
  trust: Trust
  forgetChats: boolean
  link?: Link
  center?: CenterClient
  updater?: UpdateClient
  sessions?: Sessions
  attempt?: AbortController
  retry?: NodeJS.Timeout
  delay = 3000
  syncing = Promise.resolve()
  syncError = ''
  synced = 0
  ticket = 0
  retrySync?: NodeJS.Timeout
  deferred = false
  windows: Windows = {}
  private labels?: ReturnType<typeof piDirectory>

  constructor(secrets: SecretStore, saved: Partial<SavedCenter> = {}) {
    this.id = saved.id ?? 'primary'
    const key = this.id === 'primary' ? 'pair' : 'pair-' + this.id
    this.auto = saved.auto === true
    this.trust = restoreTrust(saved.trust)
    this.forgetChats = saved.forgetChats === true
    this.view.id = this.id
    this.view.host = saved.host ?? ''
    if (saved.alias) this.view.alias = saved.alias
    this.store = {
      get: async () => {
        const value = await secrets.get(key)
        if (value) this.identify(value)
        return value
      },
      set: async (_, value) => {
        await secrets.set(key, value)
        this.identify(value)
      },
      delete: () => secrets.delete(key)
    }
  }
  private identify(value: string) {
    try {
      const { pin, cert } = JSON.parse(value)
      if (typeof pin !== 'string' || typeof cert !== 'string') return
      this.pin = pin
      this.source = createHash('sha256')
        .update(pin + '\n' + cert)
        .digest('hex')
        .slice(0, 24)
    } catch {
      /* 旧配对损坏时仍需允许用户忘记，具体错误由 connect 返回。 */
    }
  }
  async load() {
    this.view.saved = !!(await this.store.get('pair'))
    return this.view.saved
  }
  saved(): SavedCenter {
    return {
      id: this.id,
      host: this.view.host,
      auto: this.auto,
      trust: this.trust,
      ...(this.view.alias && { alias: this.view.alias }),
      ...(this.forgetChats && { forgetChats: true })
    }
  }
  get name() {
    return this.view.alias || this.view.host || '中心'
  }
  get blocked() {
    return !!this.sessions?.size && !this.center?.concurrent
  }
  catalog(windows: Windows) {
    this.labels = piDirectory(windows, this.center?.chat)
    this.view.hasRelays = Object.values(windows).some((c) => c.data.some((row) => isRelay(row.model)))
    this.windows = windows
  }
  offers(agent: Provider, model: string) {
    return (
      !!this.link &&
      !!this.view.agents?.includes(agent) &&
      !!this.windows[agent]?.data.some((row) => row.model === model)
    )
  }
  label(agent: Provider, model: string) {
    return this.labels?.label(agent, model)
  }
  connected(link: Link) {
    this.attempt = undefined
    this.link = link
    this.auto = true
    this.delay = 3000
    this.state.error = ''
    Object.assign(this.view, { status: 'online', host: link.name, code: '', saved: true })
    if (this.trust.pin !== link.id) this.trust = emptyTrust(link.id)
  }
  release(reason: string) {
    ++this.ticket
    clearTimeout(this.retrySync)
    clearTimeout(this.retry)
    this.deferred = false
    const { attempt, link, center, sessions } = this
    this.attempt = this.link = this.center = this.sessions = undefined
    this.updater?.close()
    this.updater = undefined
    this.catalog({})
    delete this.view.configuring
    delete this.view.agents
    delete this.view.catalogErrors
    delete this.view.usage
    delete this.view.canRelay
    this.view.status = this.view.saved ? 'offline' : 'idle'
    this.view.code = ''
    sessions?.reset(reason)
    center?.dispose()
    attempt?.abort()
    link?.close()
  }
}
