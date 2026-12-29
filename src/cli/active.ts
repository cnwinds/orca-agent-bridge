import { lstatSync, realpathSync } from 'node:fs'
import { relative } from 'node:path'
import type { CliId } from '../protocol.ts'

export type Executable = {
  binary: string
  entry?: string
  sdk?: string
  version: string
  source: 'managed' | 'system'
}

// 每个插件 Worker 只启用一套经过本机验证的入口，面板和网络都不能提供执行路径。
const active = new Map<CliId, { value: Executable; stamp: string }>()
function stamp(value: Executable) {
  return [value.binary, value.entry, value.sdk]
    .filter(Boolean)
    .map((file) => {
      const stat = lstatSync(file!, { bigint: true })
      if (
        !stat.isFile() ||
        relative(file!, realpathSync.native(file!)) !== '' ||
        (value.source === 'managed' && stat.nlink !== 1n)
      )
        throw Error('CLI 已变化，请检查修复。')
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/')
    })
    .join(';')
}
// 准备和启用之间可能隔着一段等待时间。切换前再次比较准备时的文件身份。
export function stageCli(id: CliId, value: Executable) {
  const before = stamp(value)
  return () => {
    if (before !== stamp(value)) throw Error('等待切换期间 CLI 文件已变化。')
    active.set(id, { value, stamp: before })
  }
}
export function useCli(id: CliId, value?: Executable) {
  if (!value) active.delete(id)
  else active.set(id, { value, stamp: stamp(value) })
}
export function selectedCli(id: CliId) {
  const item = active.get(id)
  if (!item) return
  try {
    if (item.stamp === stamp(item.value)) return item.value
  } catch {
    /* 文件已被删除或替换 */
  }
  throw Error('CLI 文件已变化，请在运行环境中检查修复。')
}
