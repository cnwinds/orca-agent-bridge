import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { summarizePage, summarizeRow } from '../diagnostic-summary.ts'
import type { Diagnostic } from '../protocol.ts'
import { messages, sanitize, type Diagnostics, type Code } from './diagnostics.ts'

// 有的组件宿主没有浏览器剪贴板。只接受本机记录的索引，不接受面板传来的正文或外部命令。
export async function diagnosticSummary(
  diagnostics: Diagnostics,
  keys: Pick<Diagnostic, 'at' | 'ref' | 'code'>[]
) {
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > 20) throw Error()
  const all = await diagnostics.store.read()
  const rows = keys.map(({ at, ref, code }) => {
    const row = sanitize(all.find((d) => d.ref === ref && d.at === at && d.code === code))
    if (!row) throw Error()
    return { ...row, message: messages[row.code as Code] }
  })
  return rows.length === 1 ? summarizeRow(rows[0]) : summarizePage(rows)
}
export function copySummary(text: string) {
  const win = process.platform === 'win32'
  const binary = win
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'clip.exe')
    : process.platform === 'darwin'
      ? '/usr/bin/pbcopy'
      : process.env.WAYLAND_DISPLAY
        ? '/usr/bin/wl-copy'
        : '/usr/bin/xclip'
  const args = binary.endsWith('/xclip') ? ['-selection', 'clipboard'] : []
  return new Promise<void>((resolve, reject) => {
    const child = execFile(binary, args, { windowsHide: true, timeout: 4500 }, (err) =>
      err ? reject(Error()) : resolve()
    )
    child.stdin?.on('error', () => reject(Error()))
    child.stdin?.end(Buffer.from(text, win ? 'utf16le' : 'utf8'))
  })
}
