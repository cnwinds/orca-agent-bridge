import {
  diagnosticMessage,
  knownCode,
  validRef,
  type Diagnostics,
  type Trace
} from '../core/diagnostics.ts'
import { safeUpdateDetails, updateStage, type UpdateDetails } from './detail.ts'
import { randomUUID } from 'node:crypto'
import type { Link } from '../core/transport.ts'
import type { DeviceUpdate } from '../protocol.ts'
import { newer } from './release.ts'

export const versionPattern = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/

// 状态只属于上报它的配对连接。目标版本由本机提供，不能由设备指定。
export function deviceUpdates(
  link: Link,
  target: string,
  permit: (sid: string, managed: boolean) => void,
  diagnostics?: Diagnostics
) {
  let trace: Trace | undefined
  let last: DeviceUpdate | undefined
  let timeout: NodeJS.Timeout | undefined
  let closed = false
  let automatic = link.autoUpdate !== false
  let migration: NodeJS.Timeout | undefined
  let attempted = false
  function cancelMigration() {
    clearTimeout(migration)
    migration = undefined
  }
  // 0.9.1 把“允许中心更新”和“自动安装”都报告为 enabled。给自行拉取留出时间，
  // 每次开启策略只补发一次，避免拒绝回执、失败状态或重复能力公告导致请求循环。
  function migrate(retry = false) {
    if (
      !automatic ||
      closed ||
      attempted ||
      migration ||
      !last?.canUpdate ||
      last.managed ||
      last.version !== '0.9.1' ||
      (!retry && last.phase === 'error')
    )
      return
    migration = setTimeout(() => {
      migration = undefined
      if (!last?.canUpdate || closed || attempted || !automatic) return
      attempted = true
      try {
        link.requestUpdate?.(last.version, target)
      } catch {
        if (!closed && last) publish({ ...last, phase: 'error', canUpdate: true })
      }
    }, 350)
    migration.unref()
  }
  function setAutoUpdate(enabled: boolean) {
    if (automatic === enabled) return
    automatic = enabled
    attempted = false
    cancelMigration()
    if (enabled) migrate(true)
  }
  function publish(info: DeviceUpdate) {
    last = info
    link.updateStatus?.(info)
  }
  link.onClose(() => {
    if (last?.phase === 'downloading' || last?.phase === 'requesting')
      trace?.fail('UPDATE_DOWNLOAD', {
        stoppedBy: 'peer',
        updateStep: last.phase === 'requesting' ? 'request' : 'download'
      })
    closed = true
    cancelMigration()
    clearTimeout(timeout)
  })
  link.requestUpdate = (current, wanted) => {
    if (
      closed ||
      !last?.canUpdate ||
      last.version !== current ||
      target !== wanted ||
      !newer(target, current)
    )
      throw Error('设备状态已变化，请刷新后核对版本和更新授权。')
    cancelMigration()
    attempted = true
    trace = diagnostics?.begin('center', 'update', { target, installed: current }, link.id)
    const previous = last
    const pending: DeviceUpdate = { ...previous, phase: 'requesting', canUpdate: false }
    // 面板消息必须是 JSON。保留原状态供发送失败时恢复。
    delete pending.failure
    publish(pending)
    timeout = setTimeout(() => {
      if (!closed && last?.phase === 'requesting') {
        const code = 'UPDATE_TIMEOUT'
        trace?.fail(code, { stoppedBy: 'timeout', updateStep: 'request' })
        publish({
          ...previous,
          phase: 'error',
          failure: {
            code,
            ...(trace && { ref: trace.ref }),
            message: diagnosticMessage({ code, updateStep: 'request' })
          }
        })
      }
    }, 12000)
    timeout.unref()
    try {
      const sid = randomUUID()
      permit(sid, previous.managed === true)
      link.send({ kind: 'requestUpdate', sid, current, target })
    } catch {
      clearTimeout(timeout)
      trace?.fail('UPDATE_DOWNLOAD', { updateStep: 'request' })
      if (!closed) publish(previous)
      throw Error('无法发送更新请求，请检查工作机连接。')
    }
  }
  function report(packet: Record<string, unknown>) {
    const { version, status, enabled, percent } = packet
    if (
      closed ||
      typeof version !== 'string' ||
      !versionPattern.test(version) ||
      (last && last.version !== version) ||
      typeof enabled !== 'boolean' ||
      typeof percent !== 'number' ||
      !Number.isInteger(percent) ||
      percent < 0 ||
      percent > 100 ||
      typeof status !== 'string' ||
      !['idle', 'downloading', 'ready', 'installing', 'error'].includes(status)
    )
      return
    const managed = packet.managed === true
    if (last && last.managed !== managed) return
    let phase: DeviceUpdate['phase']
    if (!target) phase = 'unavailable'
    else if (version === target) phase = 'current'
    else if (!newer(target, version)) phase = 'newer'
    else if (!enabled) phase = 'disabled'
    else if (status === 'ready') phase = 'waiting'
    else if (status === 'downloading' || status === 'installing' || status === 'error') phase = status
    else phase = 'available'
    clearTimeout(timeout)
    const details = packet.diagnostic as (Record<string, unknown> & UpdateDetails) | undefined
    const ref = validRef(details?.ref) ? details.ref : undefined
    if (
      phase === 'current' ||
      phase === 'newer' ||
      phase === 'error' ||
      (last?.phase === 'installing' && phase !== 'installing')
    )
      diagnostics?.watchInstall(link.id)
    let failure: DeviceUpdate['failure']
    if (phase === 'error' && last?.phase === 'error' && (!ref || ref === last.failure?.ref))
      failure = last.failure
    else if (phase === 'error') {
      const code =
        knownCode(details?.code) && details.code.startsWith('UPDATE_') ? details.code : 'UPDATE_FAILED'
      if (!trace || (ref && trace.ref !== ref))
        trace = diagnostics?.begin('center', 'update', { target, installed: version }, link.id, ref)
      const safe = safeUpdateDetails(code, details)
      const failureRef = trace?.ref ?? ref
      failure = {
        code,
        ...(failureRef && { ref: failureRef }),
        message: diagnosticMessage({ code, ...safe })
      }
      trace?.fail(code, {
        ...safe,
        stage: updateStage(code)
      })
    } else if (phase === 'installing' && last?.phase !== 'installing') {
      trace = diagnostics?.begin('center', 'install', { target, installed: version }, link.id, ref)
      diagnostics?.watchInstall(link.id, trace, packet.source === 'git' ? 210000 : undefined)
    } else if (phase === 'downloading' && last?.phase !== 'downloading') {
      trace = diagnostics?.begin('center', 'download', { target, installed: version }, link.id, ref)
    }
    if (phase === 'available' || phase === 'disabled') trace = undefined
    if (phase !== 'available') cancelMigration()
    if (automatic && enabled && status !== 'idle') attempted = true
    const manualFolderOnly = version === '0.19.1' && packet.sourceUpdates !== true
    const canSwitchSource = managed && packet.sourceUpdates === true && packet.canSwitchSource === true
    publish({
      version,
      target,
      ...(manualFolderOnly && { manualFolderOnly: true }),
      ...(canSwitchSource && { canSwitchSource: true }),
      phase,
      percent,
      managed,
      ...((packet.source === 'git' || packet.source === 'folder') && { source: packet.source }),
      ...(phase === 'waiting' && packet.needsSourceChange === true && { needsSourceChange: true }),
      ...(failure && { failure }),
      canUpdate: phase === 'available' || phase === 'error'
    })
    migrate()
    return { manualFolderOnly, canSwitchSource }
  }
  return { report, setAutoUpdate }
}
