import type { Code } from './diagnostics.ts'

// 把数据块切成行。只在新到的数据里找换行，带图片的长行不会被反复扫描。
// 某一行损坏、过长或无法处理时只跳过这一行，后面的内容照常转发。
export function lineReader(limit: number, handle: (line: string) => void, skip: (code: Code) => void) {
  let parts: string[] = []
  let size = 0
  const add = (part: string) => {
    size += part.length
    if (size > limit) parts = []
    else parts.push(part)
  }
  return (chunk: string) => {
    let start = 0
    let end
    while ((end = chunk.indexOf('\n', start)) >= 0) {
      add(chunk.slice(start, end))
      const line = parts.join('')
      const oversized = size > limit
      parts = []
      size = 0
      start = end + 1
      if (oversized) skip('STREAM_TOO_LARGE')
      else if (line.trim())
        try {
          handle(line)
        } catch (e) {
          skip(e instanceof SyntaxError ? 'STREAM_INVALID_JSON' : 'STREAM_INVALID_EVENT')
        }
    }
    if (start < chunk.length) add(chunk.slice(start))
  }
}
