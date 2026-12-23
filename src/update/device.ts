import { randomUUID } from 'node:crypto'
import type { Link } from '../core/transport.ts'
import type { DeviceUpdate } from '../protocol.ts'
import { newer } from './release.ts'

export const versionPattern = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/

// 状态只属于上报它的配对连接。目标版本由本机提供，不能由设备指定。
export function deviceUpdates(link: Link, target: string) {
  let last: DeviceUpdate | undefined
  let timeout: NodeJS.Timeout | undefined
  let closed = false
  function publish(info: DeviceUpdate) {
    last = info
    link.updateStatus?.(info)
  }
  link.onClose(() => {
    closed = true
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
    const previous = last
    publish({ ...last, phase: 'requesting', canUpdate: false })
    timeout = setTimeout(() => {
      if (!closed && last?.phase === 'requesting') publish({ ...previous, phase: 'error' })
    }, 12000)
    timeout.unref()
    try {
      link.send({ kind: 'requestUpdate', sid: randomUUID(), current, target })
    } catch {
      clearTimeout(timeout)
      if (!closed) publish(previous)
      throw Error('无法发送更新请求，请检查工作机连接。')
    }
  }
  return (packet: Record<string, unknown>) => {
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
    let phase: DeviceUpdate['phase']
    if (!target) phase = 'unavailable'
    else if (version === target) phase = 'current'
    else if (!newer(target, version)) phase = 'newer'
    else if (!enabled) phase = 'disabled'
    else if (status === 'ready') phase = 'waiting'
    else if (status === 'downloading' || status === 'installing' || status === 'error') phase = status
    else phase = 'available'
    clearTimeout(timeout)
    publish({ version, target, phase, percent, canUpdate: phase === 'available' || phase === 'error' })
  }
}
