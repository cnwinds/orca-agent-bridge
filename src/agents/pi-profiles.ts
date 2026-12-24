import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createPi } from './pi.ts'
import type { Profile } from './types.ts'

const shortName = /^[a-z0-9][a-z0-9_-]{0,31}$/i
const reserved = /^(con|prn|aux|nul|com\d|lpt\d)$/i

// 只用目录身份绑定配置。Pi 刷新登录时可能原子替换 auth.json，不能依赖凭证文件的 inode。
function directoryId(path: string) {
  try {
    const info = lstatSync(path, { bigint: true })
    if (!info.isDirectory() || relative(realpathSync.native(path), path) !== '') return
    return [info.dev, info.ino, info.birthtimeNs].join(':')
  } catch {
    return
  }
}

function inspect(path: string) {
  const identity = directoryId(path)
  if (!identity) return
  try {
    const files: string[] = []
    for (const name of ['auth.json', 'models.json', 'settings.json']) {
      const file = join(path, name)
      const info = lstatSync(file, { throwIfNoEntry: false })
      if (!info) continue
      if (!info.isFile() || info.nlink !== 1 || relative(realpathSync.native(file), file) !== '') return
      if (name !== 'settings.json') files.push(name)
    }
    if (files.length) return { identity, files }
  } catch {
    return
  }
}

// 发现阶段仅检查文件元数据，避免读取登录内容或自动启动未勾选的配置。
export function discoverPiProfiles(environment: NodeJS.ProcessEnv = process.env): Profile[] {
  const home =
    (process.platform === 'win32' ? environment.USERPROFILE : undefined) ?? environment.HOME ?? homedir()
  if (
    !isAbsolute(home) ||
    /^[\\/]{2}|[\x00-\x1f]/.test(home) ||
    resolve(home) !== home ||
    dirname(home) === home ||
    !directoryId(home)
  )
    return []
  const base = join(home, '.pi')
  const profiles = join(base, 'profiles')
  if (!directoryId(base)) return []
  const result: Profile[] = []
  function add(path: string, label: string) {
    const initial = inspect(path)
    if (!initial) return
    const { identity, files } = initial
    const current = () => {
      const next = inspect(path)
      return !!next && next.identity === identity && files.every((file) => next.files.includes(file))
    }
    result.push({
      id: label + ':' + identity,
      label,
      adapter: createPi(environment, { path, current })
    })
  }
  add(join(base, 'agent'), '默认')
  if (directoryId(profiles)) {
    try {
      for (const name of readdirSync(profiles).sort()) {
        if (shortName.test(name) && !reserved.test(name)) add(join(profiles, name), name)
      }
    } catch {
      // 自定义配置目录不可读时，仍可使用已经发现的默认配置。
    }
  }
  return result
}
