import {
  diagnosticMessage,
  Fault,
  newRef,
  type Code,
  type Diagnostics,
  type Trace
} from '../core/diagnostics.ts'
import { safeUpdateDetails, updateStage, type UpdateDetails, type UpdateStep } from './detail.ts'
import { randomUUID } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Link } from '../core/transport.ts'
import type { UpdateState } from '../protocol.ts'
import { versionPattern as offerPattern } from './device.ts'
import { files, verifyRelease, readRelease, newer } from './release.ts'

import { orcaHash, proofLimit, verifyGitInstall } from './git.ts'
import { gitProof } from './proof.ts'

const chunkSize = 512 * 1024
const maxFile = 8 * 1024 * 1024
const maxTotal = 48 * 1024 * 1024
const manualLifetime = 12000
const requestInterval = 2000
export type Install = (
  data: Map<string, Buffer>,
  currentDir: string,
  idle: () => boolean,
  git?: { version: string; hash: string; proof: Buffer },
  switchFromGit?: boolean
) => Promise<void>
export function installedVersion(dir?: string) {
  if (!dir) return ''
  try {
    const m = JSON.parse(readFileSync(join(dir, 'orca-plugin.json'), 'utf8'))
    if (m.id === 'device-bridge' && typeof m.version === 'string' && offerPattern.test(m.version))
      return m.version as string
  } catch {}
  return ''
}

// 中心只提供正在运行的已签名发行目录。不接受路径、地址或外部命令。
export function publishRelease(link: Link, dir?: string, proofFor = gitProof) {
  let checking: object | undefined
  const version = dir && existsSync(join(dir, 'release.json')) ? installedVersion(dir) : ''
  let data: Map<string, Buffer> | undefined
  let request = '',
    index = 0,
    offset = 0,
    last = 0
  let timer: NodeJS.Timeout | undefined
  let automatic = link.autoUpdate !== false
  let manual: { sid: string; expires: number } | undefined
  function clear() {
    checking = undefined
    data = undefined
    request = ''
    index = offset = 0
    clearTimeout(timer)
  }
  link.onClose(clear)
  function setAutoUpdate(enabled: boolean) {
    if (automatic === enabled) return
    automatic = enabled
    manual = undefined
    last = 0
    // 关闭后不再给旧客户端继续供包，开启时允许正在进行的单台更新完成。
    if (!automatic) clear()
  }
  function permit(sid: string, managed: boolean) {
    // 手动指令仅允许当前设备开始一次传输。0.9.1 自选分片请求编号。
    if (!automatic) manual = { sid: managed ? sid : '', expires: Date.now() + manualLifetime }
    last = 0
  }
  function serve(p: Record<string, unknown>) {
    if (p.kind !== 'releaseGet') return false
    const sid = p.sid
    try {
      if (!version || !dir || p.version !== version || typeof sid !== 'string') throw Error()
      if (sid !== request) {
        if (
          p.index !== (p.git === 1 ? files.length : 0) ||
          p.offset !== 0 ||
          Date.now() - last < requestInterval
        )
          throw Error()
        if (!automatic) {
          if (!manual || Date.now() >= manual.expires || (manual.sid && manual.sid !== sid))
            throw Error()
          manual = undefined
        }
        last = Date.now()
        clear()
        const pkg = readRelease(dir)
        if (p.git === 1) {
          // 固定顺序中不存在该索引。旧中心会拒绝此请求，不会误发完整插件。
          const hash = orcaHash(pkg)
          const token = (checking = {})
          const send = (proof?: Buffer, error = false) => {
            if (checking !== token) return
            clear()
            try {
              link.send({
                kind: 'releasePart',
                sid,
                git: 1,
                hash,
                ...(proof && { proof: proof.toString('base64') }),
                ...(error && { error: true })
              })
            } catch {
              /* 更新失败不影响会话，工作机等待超时后可以重试。 */
            }
          }
          void proofFor(version, hash).then(
            (proof) => send(proof),
            (error) =>
              send(undefined, !(error instanceof Fault && error.details.updateStep === 'git_proof'))
          )
          return true
        }
        data = pkg
        request = sid
      }
      if (p.git === 1 || !data || p.index !== index || p.offset !== offset) throw Error()
      const bytes = data.get(files[index])!
      const part = bytes.subarray(offset, offset + chunkSize)
      const frame = {
        kind: 'releasePart',
        sid,
        index,
        offset,
        size: bytes.length,
        body: part.toString('base64')
      }
      offset += part.length
      if (offset === bytes.length) {
        index++
        offset = 0
      }
      if (index === files.length) clear()
      else {
        clearTimeout(timer)
        timer = setTimeout(clear, 45000)
        timer.unref()
      }
      link.send(frame)
    } catch {
      clear()
      link.send({ kind: 'releasePart', sid, error: true })
    }
    return true
  }
  return { version, serve, setAutoUpdate, permit }
}

type Candidate = {
  state: UpdateState
  start: () => void
  pause: () => boolean
  idleChanged: () => void
}

// 一台工作机只保留一份下载。各连接独立授权、上报和验签，不跨连接复用分片。
export class UpdateQueue {
  private waiting = new Map<UpdateState, Candidate>()
  private active?: Candidate
  private stopped = false

  get current() {
    return this.active?.state
  }
  idleChanged() {
    this.active?.idleChanged()
  }
  enqueue(job: Candidate) {
    if (this.stopped) return
    this.waiting.set(job.state, job)
    this.schedule()
  }
  remove(state: UpdateState) {
    this.waiting.delete(state)
    if (this.active?.state !== state) return
    this.active = undefined
    this.schedule()
  }
  stop() {
    // Orca 可能先确认安装再重载。旧进程不能继续安装排队的旧版本。
    this.stopped = true
    this.active = undefined
    this.waiting.clear()
  }
  private schedule() {
    const old = this.active
    if (this.stopped || old?.state.status === 'installing') return
    let next = old
    for (const job of this.waiting.values())
      if (!next || newer(job.state.offered, next.state.offered)) next = job
    if (!next || next === old) return
    this.waiting.delete(next.state)
    this.active = next
    // 自动下载可在新来源撤销、断开或验签失败后重新拉取。手动许可只能用一次。
    if (old?.pause()) this.waiting.set(old.state, old)
    if (this.active === next) next.start()
  }
}

// 每次只拉一片，使用固定的文件顺序。只在整包通过签名和版本校验后交给安装器。
export class UpdateClient {
  private queue: UpdateQueue
  private diagnostics?: Diagnostics
  private trace?: Trace
  private failed?: { ref: string; code: Code } & UpdateDetails
  private sid = ''
  private index = 0
  private offset = 0
  private size = 0
  private received = 0
  private parts: Buffer[] = []
  private data = new Map<string, Buffer>()
  private timer?: NodeJS.Timeout
  private deferred?: NodeJS.Timeout
  private closed = false
  private live: () => boolean
  private link: Link
  private dir: string
  private install: Install
  private state: UpdateState
  private changed: () => void
  private requested = false
  private centerPackage = false
  private switchFromGit = false
  private git?: Parameters<Install>[3]
  private source?: (dir: string) => Promise<'git' | 'folder'>
  private supportsRemote = false

  constructor(
    link: Link,
    dir: string,
    install: Install,
    state: UpdateState,
    live: () => boolean,
    changed: () => void,
    diagnostics?: Diagnostics,
    queue = new UpdateQueue(),
    source?: (dir: string) => Promise<'git' | 'folder'>
  ) {
    this.source = source
    this.queue = queue
    this.diagnostics = diagnostics
    this.link = link
    this.dir = dir
    this.install = install
    this.state = state
    this.live = live
    this.changed = () => {
      this.report()
      changed()
    }
    link.onClose(() => this.close())
  }
  private reset() {
    delete this.state.source
    this.switchFromGit = false
    this.git = undefined
    clearTimeout(this.timer)
    this.timer = undefined
    clearTimeout(this.deferred)
    this.deferred = undefined
    this.parts = []
    this.data = new Map()
    this.index = this.offset = this.size = this.received = 0
    this.sid = ''
  }
  close() {
    if (this.closed) return
    if (this.state.status === 'downloading')
      this.trace?.fail('UPDATE_DOWNLOAD', { stoppedBy: 'peer', updateStep: 'download' })
    this.closed = true
    if (this.state.status !== 'installing') this.queue.remove(this.state)
    this.reset()
  }
  private fail(code: Code, details: UpdateDetails) {
    this.queue.remove(this.state)
    const safe = safeUpdateDetails(code, details)
    const diagnostic = this.trace?.fail(code, {
      ...safe,
      stage: updateStage(code)
    }) ?? { ref: newRef(), code }
    this.failed = { ...diagnostic, ...safe }
    if (this.closed) {
      this.changed()
      return
    }
    const message = diagnosticMessage(this.failed) + ' ' + code + ' · ' + diagnostic.ref
    this.reset()
    Object.assign(this.state, { status: 'error', message, percent: 0 })
    this.changed()
  }
  // 只上报过滤后的固定字段。诊断文案和原始异常不能随状态发往中心。
  private report() {
    const { current, status, mode, percent } = this.state
    if (this.closed || !this.supportsRemote || !current) return
    try {
      this.link.send({
        kind: 'deviceStatus',
        sid: randomUUID(),
        version: current,
        enabled: mode !== 'off',
        managed: mode !== 'off',
        ...(this.source && { sourceUpdates: true, canSwitchSource: true }),
        ...(this.state.source && { source: this.state.source }),
        status,
        ...(status === 'error' && this.failed
          ? { diagnostic: this.failed }
          : this.trace && status !== 'idle' && { diagnostic: { ref: this.trace.ref } }),
        percent
      })
    } catch {
      /* 状态没有送达不影响会话，下次变化时再上报。 */
    }
  }
  offer(value: unknown, remote = false, autoUpdate?: unknown, centerPackage = false) {
    if (this.closed) return
    const s = this.state
    const announce = remote && !this.supportsRemote
    this.supportsRemote = remote
    const version = typeof value === 'string' && offerPattern.test(value) ? value : ''
    // 一次配对连接只接受一个发行版本。重复的模型权限公告不会重复下载。
    const mismatch = !!s.offered && s.offered !== version
    const mode =
      !remote || mismatch || typeof autoUpdate !== 'boolean' ? 'off' : autoUpdate ? 'auto' : 'center'
    const first = !!version && !s.offered
    if (first) s.offered = version
    // 只有本条已配对连接明确指定中心传包时，才允许将 Git 来源迁移到本地。
    const fromCenter = mode !== 'off' && centerPackage === true && !!this.source
    const policyChanged = fromCenter !== this.centerPackage
    this.centerPackage = fromCenter
    if (!first && mode === s.mode && !policyChanged) {
      if (announce) this.report()
      return
    }
    s.mode = mode
    this.requested = false
    if (
      s.status === 'installing' ||
      (!policyChanged && mode === 'auto' && (s.status === 'downloading' || s.status === 'ready'))
    ) {
      this.changed()
      this.idleChanged()
      return
    }
    this.queue.remove(s)
    this.reset()
    Object.assign(s, { status: 'idle', percent: 0, message: '' })
    if (mode === 'auto' && newer(version, s.current)) this.enqueue('')
    else this.changed()
  }
  request(current: unknown, target: unknown, sid: string) {
    const s = this.state
    if (this.closed || !this.supportsRemote) return
    if (
      s.mode === 'off' ||
      current !== s.current ||
      target !== s.offered ||
      !newer(s.offered, s.current) ||
      (s.status !== 'idle' && s.status !== 'error')
    ) {
      this.report()
      return
    }
    this.requested = s.mode === 'center'
    this.enqueue(sid)
  }
  private enqueue(sid: string) {
    const s = this.state
    this.trace = undefined
    this.failed = undefined
    const expires = Date.now() + manualLifetime
    Object.assign(s, { status: 'idle', percent: 0, message: '' })
    let retryAt = 0
    this.queue.enqueue({
      state: s,
      idleChanged: () => this.idleChanged(),
      start: () => {
        if (s.mode === 'center' && Date.now() >= expires) {
          this.fail('UPDATE_TIMEOUT', { updateStep: 'permit' })
          return
        }
        // 发布端限制两次首片请求的间隔。切回被抢占的连接时换新编号，忽略旧分片。
        const pull = () => {
          retryAt = Date.now() + requestInterval
          this.start(s.mode === 'auto' ? randomUUID() : sid)
        }
        if (retryAt <= Date.now()) pull()
        else {
          s.status = 'downloading'
          this.timer = setTimeout(pull, retryAt - Date.now())
          this.timer.unref()
          this.changed()
        }
      },
      pause: () => {
        this.reset()
        Object.assign(s, { status: 'idle', percent: 0, message: '' })
        this.changed()
        return s.mode === 'auto' && !this.closed
      }
    })
    if (this.queue.current !== s) this.changed()
  }
  private start(sid: string) {
    this.trace = this.diagnostics?.begin('work', 'download', {
      target: this.state.offered,
      installed: this.state.current
    })
    this.failed = undefined
    this.sid = sid
    Object.assign(this.state, { status: 'downloading', percent: 0, message: '' })
    this.changed()
    if (!this.source) return this.pull()
    // 先查本机的真实安装来源。等待 Orca 时，连接可能断开或被更新的版本抢占。
    const trace = this.trace
    void this.source(this.dir)
      .then((source) => {
        if (!this.active(sid) || this.trace !== trace) return
        this.switchFromGit = this.centerPackage && source === 'git'
        this.state.source = this.switchFromGit ? 'folder' : source
        this.pull()
        this.changed()
      })
      .catch((e) => {
        if (this.active(sid) && this.trace === trace)
          this.fail('UPDATE_INSTALL', e instanceof Fault ? e.details : { updateStep: 'source' })
      })
  }
  private active(sid: string) {
    return (
      !this.closed &&
      !!sid &&
      this.sid === sid &&
      this.state.status === 'downloading' &&
      this.queue.current === this.state
    )
  }
  private pull() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.fail('UPDATE_TIMEOUT', { updateStep: 'download' }), 30000)
    this.timer.unref()
    try {
      this.link.send({
        kind: 'releaseGet',
        sid: this.sid,
        version: this.state.offered,
        ...(this.state.source === 'git' ? { git: 1, index: files.length } : { index: this.index }),
        offset: this.offset
      })
    } catch {
      this.fail('UPDATE_DOWNLOAD', { updateStep: 'download' })
    }
  }
  private ready() {
    this.sid = ''
    this.state.status = 'ready'
    this.state.message = '等待空闲后安装。'
    this.changed()
    this.idleChanged()
  }
  private async receiveGit(p: Record<string, unknown>) {
    const sid = this.sid
    const version = this.state.offered
    const hash = p.hash
    try {
      if (
        p.git !== 1 ||
        p.error ||
        typeof hash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(hash) ||
        (p.proof !== undefined &&
          (typeof p.proof !== 'string' || p.proof.length > Math.ceil(proofLimit / 3) * 4))
      )
        throw Error()
      // 仅当中心无法获取公开的签名附件时，工作机才从固定的 Release 地址补取。
      const proof =
        typeof p.proof === 'string' ? Buffer.from(p.proof, 'base64') : await gitProof(version, hash)
      if (!this.active(sid)) return
      if (p.proof !== undefined && proof.toString('base64') !== p.proof) throw Error()
      verifyGitInstall(proof, version, hash)
      this.git = { version, hash, proof }
      this.ready()
    } catch (e) {
      if (this.active(sid))
        this.fail('UPDATE_INSTALL', e instanceof Fault ? e.details : { updateStep: 'git_mismatch' })
    }
  }
  receive(p: Record<string, unknown>) {
    if (!this.active(this.sid) || p.sid !== this.sid || !this.timer) return
    if (this.state.source === 'git') {
      clearTimeout(this.timer)
      this.timer = undefined
      void this.receiveGit(p)
      return
    }
    let updateStep: UpdateStep = 'chunk'
    try {
      const size = p.size
      if (
        p.error ||
        p.index !== this.index ||
        p.offset !== this.offset ||
        typeof size !== 'number' ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size > maxFile ||
        (this.offset > 0 && size !== this.size) ||
        typeof p.body !== 'string' ||
        p.body.length > Math.ceil(chunkSize / 3) * 4
      )
        throw Error()
      this.size = size
      const part = Buffer.from(p.body, 'base64')
      if (
        part.length !== Math.min(chunkSize, size - this.offset) ||
        !part.length ||
        this.received + part.length > maxTotal
      )
        throw Error()
      this.parts.push(part)
      this.received += part.length
      this.offset += part.length
      this.state.percent = Math.floor((100 * (this.index + this.offset / size)) / files.length)
      if (this.offset === size) {
        this.data.set(files[this.index++], Buffer.concat(this.parts))
        this.parts = []
        this.offset = 0
      }
      if (this.index < files.length) {
        this.pull()
        this.changed()
        return
      }
      clearTimeout(this.timer)
      updateStep = 'signature'
      const version = verifyRelease(this.data)
      updateStep = 'version'
      if (version !== this.state.offered || !newer(version, this.state.current)) throw Error()
      this.ready()
    } catch {
      if (p.error) this.fail('UPDATE_DOWNLOAD', { updateStep: 'download' })
      else this.fail('UPDATE_INVALID', { updateStep })
    }
  }
  private allowInstall() {
    return this.state.mode === 'auto' || (this.state.mode === 'center' && this.requested)
  }
  idleChanged() {
    const s = this.state
    if (this.closed || !this.allowInstall() || s.status !== 'ready' || !this.live()) {
      clearTimeout(this.deferred)
      this.deferred = undefined
      return
    }
    if (!this.deferred) {
      this.deferred = setTimeout(() => {
        this.deferred = undefined
        if (this.allowInstall() && s.status === 'ready' && this.live() && !this.closed) this.apply()
      }, 3000)
      this.deferred.unref()
    }
  }
  private apply() {
    if (!this.allowInstall() || this.closed || this.state.status !== 'ready' || !this.live())
      throw Error('请等设备桥会话结束再安装更新。')
    clearTimeout(this.deferred)
    this.deferred = undefined
    this.state.status = 'installing'
    this.state.message = '正在安装，插件即将重载。'
    this.changed()
    void this.install(
      this.data,
      this.dir,
      () => !this.closed && this.allowInstall() && this.live(),
      this.git,
      this.switchFromGit
    )
      .then(() => {
        this.queue.stop()
        this.reset()
        Object.assign(this.state, { status: 'idle', message: 'Orca 已完成更新，请刷新核对版本。' })
        this.changed()
      })
      .catch((e: unknown) => {
        const code =
          e instanceof Fault && (e.code === 'UPDATE_ROLLBACK' || e.code === 'UPDATE_INVALID')
            ? e.code
            : 'UPDATE_INSTALL'
        this.fail(code, e instanceof Fault ? e.details : {})
      })
  }
}
