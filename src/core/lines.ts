// 把数据块切成行。只在新到的数据里找换行，带图片的长行不会被反复扫描。
export function lineReader(limit: number, handle: (line: string) => void) {
  let parts: string[] = []
  let size = 0
  return (chunk: string) => {
    let start = 0
    let end
    while ((end = chunk.indexOf('\n', start)) >= 0) {
      const line = parts.join('') + chunk.slice(start, end)
      parts = []
      size = 0
      start = end + 1
      if (line.length > limit) throw Error('单行数据过长。')
      handle(line)
    }
    if (start === chunk.length) return
    parts.push(chunk.slice(start))
    size += chunk.length - start
    if (size > limit) throw Error('单行数据过长。')
  }
}
