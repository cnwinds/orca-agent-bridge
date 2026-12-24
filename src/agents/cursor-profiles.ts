import { readdirSync } from 'node:fs'
import { createCursor, cursorCommand, cursorRoot } from './cursor.ts'
import type { Profile } from './types.ts'

// 只列出本机命令，不启动脚本。中心确认名单之后才通过对应的适配器探测模型。
export function discoverCursorProfiles(env: NodeJS.ProcessEnv = process.env): Profile[] {
  const profiles: Profile[] = []
  try {
    const files = readdirSync(cursorRoot(env), { withFileTypes: true })
    for (const file of files) {
      if (!file.isFile() || !/^agent-orca(?:-|\.)/i.test(file.name)) continue
      try {
        const command = cursorCommand(env, file.name)
        profiles.push({ id: command.id, label: command.name, adapter: createCursor(env, command) })
      } catch {
        // 无法确认身份的命令单独跳过，不影响其他命令。
      }
    }
  } catch {
    return []
  }
  return profiles.sort(
    (a, b) =>
      Number(/^agent-orca\.cmd$/i.test(b.label)) - Number(/^agent-orca\.cmd$/i.test(a.label)) ||
      a.label.localeCompare(b.label, 'en')
  )
}
