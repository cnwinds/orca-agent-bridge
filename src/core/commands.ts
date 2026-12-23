import type { CommandEvent } from './api.ts'

// 限制命令详情大小。保留命令的首尾与输出头尾，不把中心内部事件、环境或其他字段复制到会话。
function clipped(value: string, max: number) {
  return value.length <= max
    ? value
    : value.slice(0, max / 2) + '\n…（内容已截断）…\n' + value.slice(-max / 2)
}
export function commandEvent(raw: Record<string, unknown>): CommandEvent | undefined {
  const { id, cwd, text, status, exitCode, durationMs, output } = raw
  if (
    typeof id !== 'string' ||
    !id ||
    id.length > 200 ||
    typeof cwd !== 'string' ||
    !cwd ||
    cwd.length > 4096 ||
    typeof text !== 'string' ||
    /[\u0000\u202a-\u202e\u2066-\u2069]/.test(id + cwd + text) ||
    (status !== 'inProgress' && status !== 'failed' && status !== 'completed' && status !== 'declined')
  )
    return
  return {
    type: 'command',
    id,
    cwd,
    status,
    text: clipped(text, 32768),
    ...(typeof exitCode === 'number' && Number.isSafeInteger(exitCode) ? { exitCode } : {}),
    ...(typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs >= 0
      ? { durationMs }
      : {}),
    ...(status !== 'inProgress' && typeof output === 'string' ? { output: clipped(output, 65536) } : {})
  }
}
