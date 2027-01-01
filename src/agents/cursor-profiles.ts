import { readdirSync, type Dirent } from 'node:fs'
import { Fault, fault } from '../core/diagnostics.ts'
import { createCursor, cursorCommand, cursorRoot } from './cursor.ts'
import { AgentError, type Profile } from './types.ts'

const absent = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP'
}

// 只列出本机命令，不启动脚本。中心确认名单之后才通过对应的适配器探测模型。
export function discoverCursorProfiles(env: NodeJS.ProcessEnv = process.env): Profile[] {
  let root: string
  try {
    root = cursorRoot(env)
  } catch (error) {
    // 平台不适用、目录不存在或路径不合格均保持空列表；访问拒绝和系统 I/O 错误单独上报。
    if (error instanceof AgentError || absent(error)) return []
    throw fault('PROFILE_READ_FAILED')
  }
  let files: Dirent[]
  try {
    files = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    if (absent(error)) return []
    throw fault('PROFILE_READ_FAILED')
  }
  const profiles: Profile[] = []
  let failed = false
  for (const file of files) {
    if (!file.isFile() || !/^agent-orca(?:-|\.)/i.test(file.name)) continue
    try {
      const command = cursorCommand(env, file.name)
      profiles.push({ id: command.id, label: command.name, adapter: createCursor(env, command) })
    } catch (error) {
      // 无法确认身份的命令单独跳过，不影响其他命令。
      if (error instanceof Fault && error.code === 'PROFILE_READ_FAILED') failed = true
    }
  }
  if (!profiles.length && failed) throw fault('PROFILE_READ_FAILED')
  return profiles.sort(
    (a, b) =>
      Number(/^agent-orca\.cmd$/i.test(b.label)) - Number(/^agent-orca\.cmd$/i.test(a.label)) ||
      a.label.localeCompare(b.label, 'en')
  )
}
