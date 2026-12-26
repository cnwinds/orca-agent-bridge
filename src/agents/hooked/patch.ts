export type PatchLine = { op: ' ' | '-' | '+'; text: string }
export type PatchHunk = {
  context?: string
  lines: PatchLine[]
  endOfFile?: boolean
}
export type Patch =
  | { kind: 'add'; path: string; content: string }
  | { kind: 'delete'; path: string }
  | { kind: 'update'; path: string; hunks: PatchHunk[] }

const isHeader = (line: string) => line.startsWith('*** ')
const isBlank = (line: string) => line.trim() === ''
const fail = (message: string): never => {
  throw new Error(message)
}

function pathOf(line: string, prefix: string): string {
  const path = line.slice(prefix.length).trim()
  if (!path) fail('补丁中的文件路径不能为空。')
  return path
}

function parseAdd(lines: string[], start: number, path: string): { patch: Patch; next: number } {
  let i = start
  const raw: string[] = []
  while (i < lines.length && !isHeader(lines[i])) raw.push(lines[i++])
  while (raw.length && isBlank(raw[raw.length - 1])) raw.pop()
  const content = raw.map((line) => {
    if (line.startsWith('+')) return line.slice(1)
    if (isBlank(line)) return ''
    return fail('新增文件的行必须以 + 开头：' + line)
  })
  return {
    patch: {
      kind: 'add',
      path,
      content: content.length ? content.join('\n') + '\n' : ''
    },
    next: i
  }
}

function parseDelete(lines: string[], start: number, path: string): { patch: Patch; next: number } {
  return { patch: { kind: 'delete', path }, next: start }
}

function parseUpdate(lines: string[], start: number, path: string): { patch: Patch; next: number } {
  const hunks: PatchHunk[] = []
  let i = start
  let current: { context: string; raw: string[]; endOfFile: boolean } | undefined
  const finish = () => {
    if (!current) return
    const raw = current.raw
    while (raw.length && isBlank(raw[raw.length - 1])) raw.pop()
    if (!raw.length && !current.context && !current.endOfFile) {
      current = undefined
      return
    }
    if (!raw.length) fail('补丁段为空。')
    const hunkLines: PatchLine[] = raw.map((line) => {
      if (line.startsWith(' ')) return { op: ' ', text: line.slice(1) }
      if (line.startsWith('-')) return { op: '-', text: line.slice(1) }
      if (line.startsWith('+')) return { op: '+', text: line.slice(1) }
      if (line === '') return { op: ' ', text: '' }
      return fail('补丁行需以空格、- 或 + 开头：' + line)
    })
    hunks.push({
      ...(current.context ? { context: current.context } : {}),
      lines: hunkLines,
      ...(current.endOfFile ? { endOfFile: true } : {})
    })
    current = undefined
  }
  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith('*** Move to:')) fail('不支持移动文件（*** Move to）。')
    if (line.startsWith('*** ')) {
      if (line.trim() === '*** End of File') {
        if (!current) fail('*** End of File 前缺少补丁段。')
        current!.endOfFile = true
        i++
        continue
      }
      break
    }
    if (line.startsWith('@@')) {
      finish()
      current = { context: line.slice(2).trim(), raw: [], endOfFile: false }
      i++
      continue
    }
    if (!current) {
      if (isBlank(line)) {
        i++
        continue
      }
      current = { context: '', raw: [], endOfFile: false }
    }
    if (current.endOfFile) {
      if (isBlank(line)) {
        i++
        continue
      }
      fail('*** End of File 之后存在多余内容。')
    }
    current.raw.push(line)
    i++
  }
  finish()
  if (!hunks.length) fail('更新文件段缺少补丁内容。')
  return { patch: { kind: 'update', path, hunks }, next: i }
}

function splitPatchLines(input: string): string[] {
  let text = input
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  return text.split(/\r\n|\n|\r/)
}

function detectEol(text: string): string {
  const crlf = (text.match(/\r\n/g) || []).length
  const total = (text.match(/\n/g) || []).length
  return crlf > 0 && crlf >= total - crlf ? '\r\n' : '\n'
}

export function parsePatch(input: string): Patch[] {
  if (typeof input !== 'string') fail('补丁内容必须是字符串。')
  const lines = splitPatchLines(input)
  let i = 0
  while (i < lines.length && isBlank(lines[i])) i++
  let heredoc: string | undefined
  const opener = lines[i]?.match(/^(?:[A-Za-z0-9_./-]+\s+)?<<-?\s*(['"]?)([A-Za-z0-9_]+)\1\s*$/)
  if (opener) {
    heredoc = opener[2]
    i++
    while (i < lines.length && isBlank(lines[i])) i++
  }
  if (lines[i]?.trim() !== '*** Begin Patch') fail('补丁必须以 *** Begin Patch 开头。')
  i++
  const patches: Patch[] = []
  let ended = false
  while (i < lines.length) {
    const line = lines[i]
    if (isBlank(line)) {
      i++
      continue
    }
    if (line.trim() === '*** End Patch') {
      ended = true
      i++
      break
    }
    if (line.trim() === '*** End of File') fail('*** End of File 不能出现在文件段之外。')
    if (line.startsWith('*** Move to:')) fail('不支持移动文件（*** Move to）。')
    let result: { patch: Patch; next: number }
    if (line.startsWith('*** Add File:')) {
      result = parseAdd(lines, i + 1, pathOf(line, '*** Add File:'))
    } else if (line.startsWith('*** Delete File:')) {
      result = parseDelete(lines, i + 1, pathOf(line, '*** Delete File:'))
    } else if (line.startsWith('*** Update File:')) {
      result = parseUpdate(lines, i + 1, pathOf(line, '*** Update File:'))
    } else {
      return fail('不支持的补丁头或内容：' + line)
    }
    patches.push(result.patch)
    i = result.next
  }
  if (!ended) fail('补丁缺少 *** End Patch。')
  while (i < lines.length && isBlank(lines[i])) i++
  if (heredoc) {
    if (lines[i]?.trim() !== heredoc) fail('补丁缺少 heredoc 结束标记。')
    i++
    while (i < lines.length && isBlank(lines[i])) i++
  }
  if (i < lines.length) fail('*** End Patch 之后存在多余内容。')
  return patches
}

function contentLines(text: string): string[] {
  if (!text) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

function matchesAt(lines: string[], pattern: string[], start: number): boolean {
  if (start < 0 || start + pattern.length > lines.length) return false
  for (let i = 0; i < pattern.length; i++) if (lines[start + i] !== pattern[i]) return false
  return true
}

function contextMatches(line: string, context: string): boolean {
  return line === context || line.trim() === context
}

function findMatches(lines: string[], oldLines: string[], context: string): number[] {
  const limit = lines.length - oldLines.length
  if (limit < 0) return []
  const start = context ? lines.findIndex((line) => contextMatches(line, context)) : 0
  if (start < 0) return []
  const found: number[] = []
  for (let i = start; i <= limit; i++) {
    if (matchesAt(lines, oldLines, i)) found.push(i)
    if (found.length === 2) break
  }
  return found
}

function applyHunk(lines: string[], hunk: PatchHunk): void {
  const oldLines: string[] = []
  const newLines: string[] = []
  for (const line of hunk.lines) {
    if (line.op === ' ' || line.op === '-') oldLines.push(line.text)
    if (line.op === ' ' || line.op === '+') newLines.push(line.text)
  }
  if (!oldLines.length) fail('补丁段缺少可用于匹配的原文行。')
  const context = hunk.context ?? ''
  if (hunk.endOfFile) {
    const start = lines.length - oldLines.length
    if (start < 0 || !matchesAt(lines, oldLines, start)) fail('补丁匹配失败（match failed）。')
    if (context && !lines.slice(0, start + 1).some((line) => contextMatches(line, context)))
      fail('补丁匹配失败（match failed）。')
    lines.splice(start, oldLines.length, ...newLines)
    return
  }
  const found = findMatches(lines, oldLines, context)
  if (!found.length) fail('补丁匹配失败（match failed）。')
  if (found.length > 1) fail('补丁匹配不唯一（ambiguous match）。')
  lines.splice(found[0], oldLines.length, ...newLines)
}

export function updateText(text: string, patch: Patch): string {
  if (!patch || patch.kind !== 'update') throw new Error('updateText 仅接受 update 补丁。')
  if (typeof text !== 'string') fail('原文必须是字符串。')
  const eol = detectEol(text)
  const trailing = text.endsWith('\n')
  const lines = contentLines(text)
  for (const hunk of patch.hunks) applyHunk(lines, hunk)
  if (!lines.length) return ''
  return lines.join(eol) + (trailing ? eol : '')
}
