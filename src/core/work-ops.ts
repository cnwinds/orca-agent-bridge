import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createContext, Script } from 'node:vm'
import { ordinaryPart } from './edit.ts'
import { outputPath } from './command-output.ts'
import { allowedFile, type Ask } from './executor.ts'
import { toolEnv, within } from './platform.ts'
import { isWorkOp } from './work-op-names.ts'
export { isWorkOp }

export type WorkOpErrorCode =
  | 'file_not_found'
  | 'permission_denied'
  | 'invalid_file'
  | 'conflict'
  | 'rejected'
  | 'cancelled'
  | 'invalid_request'
  | 'failed'

export type ShellResult = { exitCode: number; output: string; durationMs: number }

export type WorkOpRuntime = {
  workspace: string
  fullAccess: boolean
  signal: AbortSignal
  check: () => void
  request: (ask: Ask, answer: (ok: boolean, expired?: boolean) => void) => void
  shell: (command: string, cwd: string, timeoutMs: number) => Promise<ShellResult>
  readOutput?: (ref: { id: string; offset: number }) => string | undefined
  rg: string | null
}

export class WorkOpError extends Error {
  readonly code: WorkOpErrorCode
  readonly detail?: 'approval_timeout' | 'command_timeout' | 'executor_error'
  constructor(code: WorkOpErrorCode, message: string, detail?: WorkOpError['detail']) {
    super(message)
    this.code = code
    this.detail = detail
  }
}

const LIMIT = 1024 * 1024
const HIDDEN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/
const CANCELLED = '工具调用已取消或工作区授权已失效。'
const MAX_LIST_ENTRIES = 500
const MAX_DIR_READS = 2000
const MAX_LIST_DEPTH = 10
const MAX_READ_LIMIT = 100000
const MAX_SEARCH_LIMIT = 2000
const DEFAULT_SEARCH_LIMIT = 200
const MAX_CONTEXT = 20
const MAX_FILES = 5000
const MAX_VISITED = 20000
const MAX_MATCH_ENTRIES = 5000
const MAX_MATCH_TEXT = 2000
const MAX_PREVIEW = 3000
const MAX_SEARCH_BYTES = 256 * 1024
const SEARCH_DEADLINE_MS = 15000

const invalidRequest = (message: string) => new WorkOpError('invalid_request', message)
const permissionDenied = (message: string) => new WorkOpError('permission_denied', message)
const fileNotFound = (message: string) => new WorkOpError('file_not_found', message)
const invalidFile = (message: string) => new WorkOpError('invalid_file', message)
const conflict = (message: string) => new WorkOpError('conflict', message)
const uri = (path: string) => pathToFileURL(path).href

function mapFsError(error: unknown): WorkOpError {
  if (error instanceof WorkOpError) return error
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'ENOENT') return fileNotFound('文件或目录不存在。')
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
    return permissionDenied('没有权限访问该路径。')
  if (code === 'EEXIST') return conflict('文件已存在或已变化。')
  if (code === 'EISDIR') return invalidFile('目标不是普通文件。')
  if (code === 'ENOTDIR') return invalidRequest('路径中的上级不是目录。')
  return new WorkOpError('failed', '文件操作未完成。')
}

type Resolved = { abs: string; rel: string }

// 接受项目绝对路径、./ 开头的路径和普通相对路径，其余限制沿用旧工具。
function resolveInRoot(root: string, input: unknown, allowRoot = false): Resolved {
  if (typeof input !== 'string' || !input || Buffer.byteLength(input) > 4096)
    throw invalidRequest('请提供项目内的有效路径。')
  if (Buffer.from(input).toString() !== input || HIDDEN.test(input))
    throw permissionDenied('请使用项目内的普通路径。')
  let parts: string[]
  if (isAbsolute(input)) {
    if (input.split(/[\\/]/).includes('..')) throw permissionDenied('路径不能包含上级目录。')
    if (/^[\\/]{2}/.test(input)) throw permissionDenied('路径超出项目范围。')
    const abs = resolve(input)
    if (!within(root, abs)) throw permissionDenied('路径超出项目范围。')
    const rel = relative(root, abs)
    parts = rel === '' ? [] : rel.split(sep)
  } else {
    let rest = input.replace(/\\/g, '/')
    while (rest.startsWith('./')) rest = rest.slice(2)
    if (rest === '.' || rest === '') parts = []
    else {
      rest = rest.replace(/\/+$/, '')
      if (rest === '' || rest === '.') parts = []
      else parts = rest.split('/')
    }
  }
  if (parts.length === 0) {
    if (!allowRoot) throw permissionDenied('请提供项目内的文件路径。')
    if (!allowedFile(root, uri(root))) throw permissionDenied('项目路径无效或包含链接。')
    return { abs: root, rel: '' }
  }
  if (parts.some((part) => !ordinaryPart(part)))
    throw permissionDenied('路径超出项目范围、包含链接或属于受保护路径。')
  const abs = join(root, ...parts)
  if (!allowedFile(root, uri(abs)))
    throw permissionDenied('路径超出项目范围、包含链接或属于受保护路径。')
  return { abs, rel: parts.join('/') }
}

function recheckPath(rt: WorkOpRuntime, input: unknown, abs: string, rel: string) {
  const now = resolveInRoot(rt.workspace, input)
  if (now.abs !== abs || now.rel !== rel) throw conflict('目标路径已变化，请重新读取。')
}

type Snapshot = {
  text: string
  size: number
  sha256: string
  mode: number
  ino: number
  dev: number
  totalLines: number
}

function splitLines(text: string): string[] {
  if (text === '') return []
  const lines: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      lines.push(text.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < text.length) lines.push(text.slice(start))
  return lines
}

function linesOf(text: string): string[] {
  return splitLines(text).map((line) => line.replace(/\r?\n$/, ''))
}

function stripTrailingEol(text: string): string {
  return text.replace(/\r?\n$/, '')
}

function snapshotText(file: string): Snapshot | undefined {
  let before
  try {
    before = lstatSync(file, { throwIfNoEntry: false })
  } catch (error) {
    throw mapFsError(error)
  }
  if (!before) return undefined
  if (!before.isFile() || before.nlink !== 1) throw invalidFile('仅支持无链接的普通文本文件。')
  if (before.size > LIMIT) throw invalidFile('仅支持 1 MiB 以内的文本文件。')
  let fd: number
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    throw mapFsError(error)
  }
  try {
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.ino !== before.ino ||
      stat.dev !== before.dev ||
      stat.size !== before.size
    )
      throw invalidFile('文件不是有效的普通文本或读取时已改变。')
    const data = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const read = readSync(fd, data, offset, stat.size - offset, null)
      if (!read) throw invalidFile('文件读取不完整。')
      offset += read
    }
    const text = data.toString('utf8')
    if (text.includes('\0') || !Buffer.from(text).equals(data) || fstatSync(fd).size !== data.length)
      throw invalidFile('文件不是有效的 UTF-8 文本或读取时已改变。')
    return {
      text,
      size: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
      mode: stat.mode,
      ino: stat.ino,
      dev: stat.dev,
      totalLines: splitLines(text).length
    }
  } finally {
    closeSync(fd)
  }
}

function clipText(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = max
  const code = text.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff) cut--
  return text.slice(0, cut) + '…'
}

function diffLine(raw: string, atEof: boolean) {
  const newline = raw.endsWith('\n')
  let body = newline ? raw.slice(0, -1) : raw
  if (body.endsWith('\r')) body = body.slice(0, -1) + '\\r'
  if (atEof && !newline) body += '（末尾无换行）'
  return body
}

function diffPreview(rel: string, before: string | undefined, after: string): string {
  const oldLines = before === undefined ? [] : splitLines(before)
  const newLines = splitLines(after)
  let prefix = 0
  const min = Math.min(oldLines.length, newLines.length)
  while (prefix < min && oldLines[prefix] === newLines[prefix]) prefix++
  let suffix = 0
  while (
    suffix < min - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  )
    suffix++
  const oldEnd = oldLines.length - suffix
  const newEnd = newLines.length - suffix
  let full = before === undefined ? '新建 ' + rel : '修改 ' + rel + ' · 第 ' + (prefix + 1) + ' 行'
  function append(line: string) {
    if (full.length + line.length + 1 > MAX_PREVIEW)
      throw invalidRequest('逐次审批仅支持可完整预览的差异，请拆分修改后重试。')
    full += '\n' + line
  }
  // 对相距很远的小改动分段展示。只在有限窗口内对齐相同行，找不到就把剩余部分完整列出。
  let i = prefix,
    j = prefix
  while (i < oldEnd || j < newEnd) {
    if (i !== prefix || j !== prefix) append('第 ' + (i + 1) + ' 行 → 第 ' + (j + 1) + ' 行')
    const offsets = new Map<string, number>()
    for (let x = i; x < Math.min(i + 64, oldEnd); x++)
      if (!offsets.has(oldLines[x])) offsets.set(oldLines[x], x)
    let a = oldEnd,
      b = newEnd
    for (let y = j; y < Math.min(j + 64, newEnd); y++) {
      const x = offsets.get(newLines[y])
      if (x !== undefined && x + y < a + b) {
        a = x
        b = y
      }
    }
    for (; i < a; i++) append('- ' + diffLine(oldLines[i], i === oldLines.length - 1))
    for (; j < b; j++) append('+ ' + diffLine(newLines[j], j === newLines.length - 1))
    while (i < oldEnd && j < newEnd && oldLines[i] === newLines[j]) {
      i++
      j++
    }
  }
  return full
}

type Args = Record<string, unknown>

function checkArgs(args: unknown): Args {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalidRequest('工具参数无效。')
  return args as Args
}

function fields(args: Args, allowed: readonly string[], required: readonly string[]) {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw invalidRequest('不支持的参数：' + key)
  }
  for (const key of required) {
    if (!Object.hasOwn(args, key) || args[key] === undefined) throw invalidRequest('缺少参数：' + key)
  }
}

function intArg(value: unknown, fallback: number, min: number, max: number, name: string) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw invalidRequest(name + ' 需为 ' + min + ' 到 ' + max + ' 之间的整数。')
  return value
}

function boolArg(value: unknown, name: string) {
  if (value === undefined) return false
  if (typeof value !== 'boolean') throw invalidRequest(name + ' 需为布尔值。')
  return value
}

function askApproval(
  rt: WorkOpRuntime,
  kind: 'edit' | undefined,
  command: string,
  reason: string
): Promise<void> {
  rt.check()
  return new Promise<void>((resolvePromise, reject) => {
    let done = false
    const abort = () => {
      if (done) return
      done = true
      reject(new WorkOpError('cancelled', CANCELLED))
    }
    if (rt.signal.aborted) return abort()
    rt.signal.addEventListener('abort', abort, { once: true })
    rt.request({ kind, id: randomUUID(), cwd: rt.workspace, command, reason }, (ok, expired) => {
      if (done) return
      done = true
      rt.signal.removeEventListener('abort', abort)
      if (ok === true && expired !== true) resolvePromise()
      else
        reject(
          new WorkOpError(
            'rejected',
            expired === true ? '工作机审批超时未确认，操作未执行。' : '工作机拒绝操作。',
            expired ? 'approval_timeout' : undefined
          )
        )
    })
  }).then(() => rt.check())
}

function shaArg(value: unknown, allowNull: boolean): string | null {
  if (value === null && allowNull) return null
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/.test(value))
    throw invalidRequest('sha256 需为 64 位十六进制字符串' + (allowNull ? '或 null。' : '。'))
  return value.toLowerCase()
}

async function readOp(args: Args, rt: WorkOpRuntime) {
  fields(args, ['path', 'start', 'limit'], ['path'])
  const start = intArg(args.start, 1, 1, 1_000_000_000, 'start')
  const limit = intArg(args.limit, 2000, 1, MAX_READ_LIMIT, 'limit')
  rt.check()
  const ref = typeof args.path === 'string' && outputPath(args.path, rt.workspace)
  const snap = ref ? undefined : snapshotText(resolveInRoot(rt.workspace, args.path).abs)
  const text = ref ? rt.readOutput?.(ref) : snap?.text
  if (text === undefined)
    throw fileNotFound(ref ? '当前会话中没有该命令输出，或输出已过期。' : '文件不存在。')
  const lines = splitLines(text)
  const startIndex = start - 1
  const end = Math.min(lines.length, startIndex + limit)
  const content = startIndex >= lines.length ? '' : lines.slice(startIndex, end).join('')
  return {
    content,
    totalLines: lines.length,
    size: snap?.size ?? Buffer.byteLength(text),
    sha256: snap?.sha256 ?? createHash('sha256').update(text).digest('hex'),
    truncated: startIndex < lines.length && end < lines.length
  }
}

type ListEntry = { path: string; type: 'file' | 'directory' }

async function listOp(args: Args, rt: WorkOpRuntime) {
  fields(args, ['path', 'depth'], ['path'])
  const { abs, rel: baseRel } = resolveInRoot(rt.workspace, args.path, true)
  const depth = intArg(args.depth, 1, 0, MAX_LIST_DEPTH, 'depth')
  let stat
  try {
    stat = lstatSync(abs, { throwIfNoEntry: false })
  } catch (error) {
    throw mapFsError(error)
  }
  if (!stat) throw fileNotFound('目录不存在。')
  if (!stat.isDirectory()) throw invalidRequest('目标不是目录。')
  rt.check()
  const entries: ListEntry[] = []
  let truncated = false
  if (depth > 0) {
    const queue: { dir: string; level: number; prefix: string }[] = [
      { dir: abs, level: 1, prefix: baseRel }
    ]
    outer: while (queue.length) {
      rt.check()
      const { dir, level, prefix } = queue.shift()!
      let handle
      try {
        handle = opendirSync(dir)
      } catch (error) {
        if (dir === abs) throw mapFsError(error)
        truncated = true
        continue
      }
      try {
        let reads = 0
        for (;;) {
          const item = handle.readSync()
          if (!item) break
          if (++reads > MAX_DIR_READS) {
            truncated = true
            break
          }
          if (!item.isFile() && !item.isDirectory()) continue
          if (!ordinaryPart(item.name)) continue
          const childAbs = join(dir, item.name)
          if (!allowedFile(rt.workspace, uri(childAbs))) continue
          const rel = prefix ? prefix + '/' + item.name : item.name
          entries.push({ path: './' + rel, type: item.isDirectory() ? 'directory' : 'file' })
          if (entries.length >= MAX_LIST_ENTRIES) {
            truncated = true
            break outer
          }
          if (item.isDirectory() && level < depth)
            queue.push({ dir: childAbs, level: level + 1, prefix: rel })
        }
      } finally {
        handle.closeSync()
      }
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { entries, truncated }
}

async function writeOp(args: Args, rt: WorkOpRuntime) {
  fields(args, ['path', 'content', 'sha256'], ['path', 'content', 'sha256'])
  const { abs, rel } = resolveInRoot(rt.workspace, args.path)
  const content = args.content
  if (
    typeof content !== 'string' ||
    Buffer.byteLength(content) > LIMIT ||
    content.includes('\0') ||
    Buffer.from(content).toString() !== content
  )
    throw invalidRequest('仅支持写入 1 MiB 以内的 UTF-8 文本。')
  const expected = shaArg(args.sha256, true)
  rt.check()
  const old = snapshotText(abs)
  if (!old) {
    if (expected !== null) throw conflict('文件不存在或已变化，请重新读取。')
  } else {
    if (expected === null) throw conflict('同名文件已经存在，拒绝覆盖。')
    if (old.sha256 !== expected) throw conflict('原文摘要不一致，请重新读取后再修改。')
    if (!(old.mode & 0o200)) throw permissionDenied('文件不可写。')
  }
  if (old && old.text === content) return { lines: old.totalLines, size: old.size }
  if (!rt.fullAccess) {
    if (HIDDEN.test(content) || (old && HIDDEN.test(old.text)))
      throw invalidRequest('逐次审批不支持包含不可显示控制字符的内容。')
    await askApproval(
      rt,
      'edit',
      diffPreview(rel, old?.text, content),
      '仅本次写入，确认后重新核对文件。'
    )
  }
  rt.check()
  recheckPath(rt, args.path, abs, rel)
  const now = snapshotText(abs)
  if (!old) {
    if (now) throw conflict('等待确认时文件已创建，请重新读取。')
  } else if (
    !now ||
    now.ino !== old.ino ||
    now.dev !== old.dev ||
    now.text !== old.text ||
    now.mode !== old.mode ||
    now.sha256 !== old.sha256
  )
    throw conflict('等待确认时文件已改变，请重新读取后再修改。')
  try {
    if (!now) writeFileSync(abs, content, { flag: 'wx', mode: 0o600 })
    else {
      const temp = join(dirname(abs), '.device-edit-' + randomUUID())
      writeFileSync(temp, content, { flag: 'wx', mode: old!.mode & 0o777 })
      try {
        renameSync(temp, abs)
      } catch (error) {
        try {
          unlinkSync(temp)
        } catch {}
        throw error
      }
    }
  } catch (error) {
    throw mapFsError(error)
  }
  return { lines: splitLines(content).length, size: Buffer.byteLength(content) }
}

async function deleteOp(args: Args, rt: WorkOpRuntime) {
  fields(args, ['path', 'sha256'], ['path', 'sha256'])
  const { abs, rel } = resolveInRoot(rt.workspace, args.path)
  const expected = shaArg(args.sha256, false)!
  rt.check()
  const old = snapshotText(abs)
  if (!old) throw fileNotFound('文件不存在。')
  if (old.sha256 !== expected) throw conflict('原文摘要不一致，请重新读取后再删除。')
  if (!rt.fullAccess) {
    await askApproval(
      rt,
      'edit',
      '删除 ' + rel + '\n\n共 ' + old.totalLines + ' 行，' + old.size + ' 字节。',
      '仅本次删除，确认后重新核对文件。'
    )
  }
  rt.check()
  recheckPath(rt, args.path, abs, rel)
  const now = snapshotText(abs)
  if (
    !now ||
    now.ino !== old.ino ||
    now.dev !== old.dev ||
    now.text !== old.text ||
    now.mode !== old.mode ||
    now.sha256 !== old.sha256
  )
    throw conflict('等待确认时文件已改变，请重新读取后再删除。')
  try {
    unlinkSync(abs)
  } catch (error) {
    throw mapFsError(error)
  }
  return { deleted: true }
}

async function shellOp(args: Args, rt: WorkOpRuntime) {
  fields(args, ['command', 'cwd', 'timeoutMs'], ['command'])
  const command = args.command
  if (
    typeof command !== 'string' ||
    !command.trim() ||
    Buffer.byteLength(command) > 32768 ||
    Buffer.from(command).toString() !== command ||
    HIDDEN.test(command)
  )
    throw invalidRequest('命令为空、过长或包含不可显示字符。')
  const cwd =
    args.cwd === undefined ? { abs: rt.workspace, rel: '' } : resolveInRoot(rt.workspace, args.cwd, true)
  let stat
  try {
    stat = lstatSync(cwd.abs, { throwIfNoEntry: false })
  } catch (error) {
    throw mapFsError(error)
  }
  if (!stat) throw fileNotFound('执行目录不存在。')
  if (!stat.isDirectory()) throw invalidRequest('执行目录不存在或不是目录。')
  const requested = intArg(args.timeoutMs, 120000, 1, 600000, 'timeoutMs')
  const timeoutMs = Math.min(requested, 120000)
  rt.check()
  return await rt.shell(command, cwd.abs, timeoutMs)
}

// ---------- 搜索 ----------

type SearchMatch = { path: string; line?: number; text?: string; context?: boolean }
type SearchResult = { matches: SearchMatch[]; truncated: boolean }
type MatchSink = { matches: SearchMatch[]; bytes: number; truncated: boolean }

function sink(truncated: boolean): MatchSink {
  return { matches: [], bytes: 32, truncated }
}

function addMatch(out: MatchSink, entry: SearchMatch): boolean {
  if (out.matches.length >= MAX_MATCH_ENTRIES) {
    out.truncated = true
    return false
  }
  const size = Buffer.byteLength(JSON.stringify(entry)) + (out.matches.length ? 1 : 0)
  if (out.bytes + size > MAX_SEARCH_BYTES) {
    out.truncated = true
    return false
  }
  out.matches.push(entry)
  out.bytes += size
  return true
}
type Candidate = { abs: string; rel: string; fromBase: string; base: string }

const FILE_TYPES: Record<string, string[]> = {
  ts: ['ts', 'tsx', 'mts', 'cts'],
  js: ['js', 'jsx', 'mjs', 'cjs'],
  py: ['py', 'pyi'],
  json: ['json'],
  md: ['md', 'markdown'],
  css: ['css', 'scss', 'sass', 'less'],
  html: ['html', 'htm'],
  go: ['go'],
  rust: ['rs'],
  rs: ['rs'],
  java: ['java'],
  c: ['c', 'h'],
  cpp: ['cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx'],
  cs: ['cs'],
  rb: ['rb'],
  php: ['php'],
  sh: ['sh', 'bash', 'zsh'],
  yaml: ['yaml', 'yml'],
  xml: ['xml'],
  sql: ['sql'],
  vue: ['vue'],
  svelte: ['svelte'],
  toml: ['toml'],
  txt: ['txt']
}

function typeExtensions(type: unknown): Set<string> {
  if (
    typeof type !== 'string' ||
    !type.trim() ||
    type.length > 64 ||
    type.includes('\0') ||
    Buffer.from(type).toString() !== type
  )
    throw invalidRequest('type 需为非空文件类型名。')
  const key = type.toLowerCase().replace(/^\./, '')
  return new Set(FILE_TYPES[key] ?? [key])
}

function checkSafeRegex(source: string) {
  if (Buffer.byteLength(source) > 2000) throw invalidRequest('正则表达式过长。')
  if (/\\[1-9]/.test(source) || /\\k</.test(source) || /\(\?<[=!]/.test(source))
    throw invalidRequest('正则表达式包含不安全的写法。')
  type Frame = { hasQuant: boolean; hasAlt: boolean }
  const frames: Frame[] = [{ hasQuant: false, hasAlt: false }]
  const top = () => frames[frames.length - 1]
  let unbounded = 0
  const quantifier = (index: number): { len: number; max: number } | null => {
    const c = source[index]
    if (c === '*' || c === '+') return { len: 1, max: Infinity }
    if (c === '?') return { len: 1, max: 1 }
    if (c === '{') {
      const match = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(index))
      if (!match) return null
      const min = Number(match[1])
      const max = match[2] === undefined ? min : match[2] === '' ? Infinity : Number(match[2])
      return { len: match[0].length, max: Math.max(min, max) }
    }
    return null
  }
  for (let i = 0; i < source.length;) {
    const c = source[i]
    if (c === '\\') {
      i += 2
      continue
    }
    if (c === '[') {
      i++
      if (source[i] === '^' || source[i] === '!') i++
      if (source[i] === ']') i++
      while (i < source.length && source[i] !== ']') {
        if (source[i] === '\\') i++
        i++
      }
      i++
      continue
    }
    if (c === '(') {
      let j = i + 1
      if (source[j] === '?') {
        if (source[j + 1] === ':' || source[j + 1] === '=' || source[j + 1] === '!') j += 2
        else if (source[j + 1] === '<' && source[j + 2] !== '=' && source[j + 2] !== '!') {
          const end = source.indexOf('>', j + 2)
          j = end === -1 ? source.length : end + 1
        } else j += 1
      }
      frames.push({ hasQuant: false, hasAlt: false })
      i = j
      continue
    }
    if (c === ')') {
      const frame = frames.pop() ?? { hasQuant: false, hasAlt: false }
      i++
      const q = quantifier(i)
      if (q) {
        if (frame.hasQuant || frame.hasAlt) throw invalidRequest('正则表达式包含可能阻塞的重复结构。')
        if (q.max !== Infinity && q.max > 1000) throw invalidRequest('正则表达式重复次数过大。')
        if (q.max === Infinity && ++unbounded > 6) throw invalidRequest('正则表达式包含过多重复结构。')
        i += q.len
        top().hasQuant = true
      } else if (frame.hasQuant) top().hasQuant = true
      continue
    }
    const q = quantifier(i)
    if (q) {
      if (q.max !== Infinity && q.max > 1000) throw invalidRequest('正则表达式重复次数过大。')
      if (q.max === Infinity && ++unbounded > 6) throw invalidRequest('正则表达式包含过多重复结构。')
      top().hasQuant = true
      i += q.len
      continue
    }
    if (c === '|') top().hasAlt = true
    i++
  }
}

function compileSearch(pattern: string, literal: boolean, ignoreCase: boolean, multiline: boolean) {
  if (Buffer.byteLength(pattern) > 4096) throw invalidRequest('搜索模式过长。')
  let source = pattern
  if (literal) source = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  else checkSafeRegex(pattern)
  const flags = (ignoreCase ? 'i' : '') + (multiline ? 'gms' : '')
  try {
    new RegExp(source, flags)
    return { source, flags }
  } catch {
    throw invalidRequest('正则表达式无效。')
  }
}

function buildGlob(glob: string | undefined) {
  if (glob === undefined) return undefined
  if (
    Buffer.byteLength(glob) > 512 ||
    (glob.match(/\*\*|\*/g)?.length ?? 0) > 4 ||
    (glob.match(/\{/g)?.length ?? 0) > 2 ||
    (glob.match(/,/g)?.length ?? 0) > 16
  )
    throw invalidRequest('文件名模式过于复杂，请缩小范围。')
  let pattern = glob.replace(/\\/g, '/')
  while (pattern.startsWith('./')) pattern = pattern.slice(2)
  if (pattern.startsWith('/')) pattern = pattern.slice(1)
  const hasSlash = pattern.includes('/')
  let out = ''
  let braces = 0
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:[^/]+/)*'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else out += '[^/]*'
    } else if (c === '?') out += '[^/]'
    else if (c === '{') {
      out += '(?:'
      braces++
    } else if (c === '}' && braces > 0) {
      out += ')'
      braces--
    } else if (c === ',' && braces > 0) out += '|'
    else if (c === '[') {
      let j = i + 1
      let cls = ''
      if (pattern[j] === '!' || pattern[j] === '^') {
        cls += '^'
        j++
      }
      if (pattern[j] === ']') {
        cls += '\\]'
        j++
      }
      while (j < pattern.length && pattern[j] !== ']') {
        if (pattern[j] === '\\' && j + 1 < pattern.length) {
          cls += '\\' + pattern[j + 1]
          j += 2
        } else {
          cls += pattern[j] === '\\' ? '\\\\' : pattern[j]
          j++
        }
      }
      if (j >= pattern.length) out += '\\['
      else {
        out += '[' + cls + ']'
        i = j
      }
    } else if ('.+^$()|[]\\'.includes(c)) out += '\\' + c
    else out += c
  }
  try {
    return { re: new RegExp('^' + out + '$'), hasSlash }
  } catch {
    throw invalidRequest('glob 模式无效。')
  }
}

function matchesGlob(glob: { re: RegExp; hasSlash: boolean } | undefined, file: Candidate): boolean {
  if (!glob) return true
  if (!glob.hasSlash) return glob.re.test(file.base)
  return glob.re.test(file.fromBase) || glob.re.test(file.rel)
}

function collectFiles(
  rt: WorkOpRuntime,
  startAbs: string,
  startIsFile: boolean,
  glob: { re: RegExp; hasSlash: boolean } | undefined,
  types: Set<string> | undefined
) {
  const root = rt.workspace
  const files: Candidate[] = []
  let truncated = false
  const add = (abs: string) => {
    const base = basename(abs)
    const rel = relative(root, abs).split(sep).join('/')
    const fromBase = startIsFile ? base : relative(startAbs, abs).split(sep).join('/')
    const candidate: Candidate = { abs, rel, fromBase, base }
    if (!matchesGlob(glob, candidate)) return
    if (types) {
      const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1).toLowerCase() : ''
      if (!types.has(ext)) return
    }
    files.push(candidate)
  }
  if (startIsFile) add(startAbs)
  else {
    const queue = [startAbs]
    let visited = 0
    outer: while (queue.length) {
      rt.check()
      const dir = queue.shift()!
      let handle
      try {
        handle = opendirSync(dir)
      } catch (error) {
        if (dir === startAbs) throw mapFsError(error)
        truncated = true
        continue
      }
      try {
        let reads = 0
        for (;;) {
          const item = handle.readSync()
          if (!item) break
          if (++visited > MAX_VISITED) {
            truncated = true
            break outer
          }
          if (++reads > MAX_DIR_READS) {
            truncated = true
            break
          }
          if (!item.isFile() && !item.isDirectory()) continue
          if (!ordinaryPart(item.name)) continue
          const abs = join(dir, item.name)
          if (!allowedFile(root, uri(abs))) continue
          if (item.isDirectory()) {
            if (queue.length >= MAX_VISITED) truncated = true
            else queue.push(abs)
            continue
          }
          if (files.length >= MAX_FILES) {
            truncated = true
            break outer
          }
          let stat
          try {
            stat = lstatSync(abs, { throwIfNoEntry: false })
          } catch {
            continue
          }
          if (!stat || !stat.isFile() || stat.nlink !== 1 || stat.size > LIMIT) continue
          add(abs)
        }
      } finally {
        handle.closeSync()
      }
    }
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return { files, truncated }
}

function emitLineMatches(
  out: MatchSink,
  outPath: string,
  lines: string[],
  matched: number[],
  context: number
): boolean {
  const primary = new Set(matched)
  const map = new Map<number, boolean>()
  for (const index of matched) {
    const from = Math.max(0, index - context)
    const to = Math.min(lines.length - 1, index + context)
    for (let j = from; j <= to; j++) {
      const isContext = !primary.has(j)
      if (!map.has(j) || !isContext) map.set(j, isContext)
    }
  }
  const order = [...map.keys()].sort((a, b) => a - b)
  for (const index of order) {
    const isContext = map.get(index) === true
    const entry: SearchMatch = {
      path: outPath,
      line: index + 1,
      text: clipText(lines[index] ?? '', MAX_MATCH_TEXT)
    }
    if (isContext) entry.context = true
    if (!addMatch(out, entry)) return false
  }
  return true
}

type MultilineItem = { line: number; endLine: number; text: string }

function emitMultilineMatches(
  out: MatchSink,
  outPath: string,
  lines: string[],
  items: MultilineItem[],
  context: number
): boolean {
  const primaryLines = new Set(items.map((item) => item.line))
  const contextLines = new Set<number>()
  for (const item of items) {
    for (let l = Math.max(1, item.line - context); l < item.line; l++)
      if (!primaryLines.has(l)) contextLines.add(l)
    for (let l = item.endLine + 1; l <= Math.min(lines.length, item.endLine + context); l++)
      if (!primaryLines.has(l)) contextLines.add(l)
  }
  type Event = { line: number; context: boolean; text: string }
  const events: Event[] = []
  for (const line of contextLines) events.push({ line, context: true, text: lines[line - 1] ?? '' })
  for (const item of items) events.push({ line: item.line, context: false, text: item.text })
  events.sort((a, b) => a.line - b.line || Number(a.context) - Number(b.context))
  for (const event of events) {
    const entry: SearchMatch = {
      path: outPath,
      line: event.line,
      text: clipText(event.text, MAX_MATCH_TEXT)
    }
    if (event.context) entry.context = true
    if (!addMatch(out, entry)) return false
  }
  return true
}

type SearchContext = {
  rt: WorkOpRuntime
  files: Candidate[]
  walkTruncated: boolean
  explicit: boolean
  pattern: string
  literal: boolean
  ignoreCase: boolean
  multiline: boolean
  context: number
  limit: number
  source: string
  flags: string
}

const VM_SEARCH = `
{
const NL = String.fromCharCode(10), CR = String.fromCharCode(13)
const re = new RegExp(source, flags)
if (multiline) {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  const items = []
  let exceeded = false
  let m
  re.lastIndex = 0
  while ((m = re.exec(text))) {
    if (m[0] === '') {
      re.lastIndex++
      if (m.index >= text.length) break
    }
    if (items.length >= remaining) {
      exceeded = true
      break
    }
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid] <= m.index) lo = mid
      else hi = mid - 1
    }
    const line = lo + 1
    const endIndex = m.index + Math.max(m[0].length - 1, 0)
    lo = 0
    hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid] <= endIndex) lo = mid
      else hi = mid - 1
    }
    items.push({ line, endLine: lo + 1, text: m[0] })
  }
  result = { items, exceeded }
} else {
  let lines = text.split(NL)
  if (text === '') lines = []
  else if (text.endsWith(NL)) lines.pop()
  const matched = []
  let exceeded = false
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]
    if (line.endsWith(CR)) line = line.slice(0, -1)
    if (re.test(line)) {
      if (matched.length >= remaining) {
        exceeded = true
        break
      }
      matched.push(i)
    }
  }
  result = { matched, exceeded }
}
}
`

async function searchWithNode(ctx: SearchContext): Promise<SearchResult> {
  const { rt, files, context, limit, multiline, explicit, source, flags } = ctx
  const out = sink(ctx.walkTruncated)
  const box = createContext({ source, flags, multiline, text: '', remaining: 0, result: null }) as {
    text: string
    remaining: number
    result: unknown
  }
  const script = new Script(VM_SEARCH)
  let primary = 0
  const deadline = Date.now() + SEARCH_DEADLINE_MS
  for (const file of files) {
    rt.check()
    const left = deadline - Date.now()
    if (left <= 0) throw new WorkOpError('failed', '搜索超时，请缩小范围。')
    let snap
    try {
      if (!allowedFile(rt.workspace, uri(file.abs))) continue
      snap = snapshotText(file.abs)
    } catch (error) {
      if (explicit && error instanceof WorkOpError && error.code === 'invalid_file') throw error
      continue
    }
    if (!snap) continue
    box.text = snap.text
    box.remaining = Math.max(0, limit - primary)
    box.result = null
    try {
      script.runInContext(box, { timeout: Math.max(1, Math.min(2000, left)) })
    } catch (error) {
      if ((error as { code?: string })?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT')
        throw new WorkOpError('failed', '搜索超时，请缩小范围。')
      throw new WorkOpError('failed', '搜索执行失败。')
    }
    const result = box.result as
      { matched: number[]; exceeded: boolean } | { items: MultilineItem[]; exceeded: boolean } | null
    if (!result) continue
    const outPath = './' + file.rel
    let exceeded = false
    if (multiline) {
      const items = (result as { items: MultilineItem[] }).items
      primary += items.length
      if (items.length) {
        const lines = linesOf(snap.text)
        if (!emitMultilineMatches(out, outPath, lines, items, context)) exceeded = true
      }
    } else {
      const matched = (result as { matched: number[] }).matched
      primary += matched.length
      if (matched.length) {
        const lines = linesOf(snap.text)
        if (!emitLineMatches(out, outPath, lines, matched, context)) exceeded = true
      }
    }
    if (result.exceeded) {
      out.truncated = true
      exceeded = true
    }
    if (exceeded) break
    if (out.matches.length >= MAX_MATCH_ENTRIES) {
      out.truncated = true
      break
    }
  }
  return { matches: out.matches, truncated: out.truncated }
}

type RgResult = {
  failed: boolean
  stopped: boolean
  cancelled?: boolean
  timedOut?: boolean
  error?: unknown
  code?: number | null
}

function runRg(
  rg: string,
  args: string[],
  rt: WorkOpRuntime,
  onEvent: (msg: Record<string, unknown>) => 'stop' | void
): Promise<RgResult> {
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(rg, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: toolEnv()
      })
    } catch {
      return resolvePromise({ failed: true, stopped: false })
    }
    let done = false
    let stopped = false
    let buffer = ''
    const finish = (result: RgResult) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearInterval(watch)
      resolvePromise(result)
    }
    const kill = () => {
      try {
        child.kill()
      } catch {}
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (done) return
      buffer += chunk
      if (buffer.length > 8 * 1024 * 1024) {
        kill()
        return finish({ failed: true, stopped: false })
      }
      let index
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!line.trim()) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          kill()
          return finish({ failed: true, stopped: false })
        }
        try {
          if (onEvent(msg) === 'stop') {
            stopped = true
            kill()
            return finish({ failed: false, stopped: true })
          }
        } catch (error) {
          kill()
          return finish({ failed: false, stopped, error })
        }
      }
    })
    child.on('error', () => finish({ failed: true, stopped }))
    child.on('close', (code) => {
      if (stopped) return finish({ failed: false, stopped: true, code })
      if (code === 0 || code === 1) return finish({ failed: false, stopped: false, code })
      finish({ failed: true, stopped: false, code })
    })
    const watch = setInterval(() => {
      try {
        rt.check()
      } catch {
        kill()
        finish({ failed: false, stopped: false, cancelled: true })
      }
    }, 200)
    const timer = setTimeout(() => {
      kill()
      finish({ failed: false, stopped: false, timedOut: true })
    }, SEARCH_DEADLINE_MS)
  })
}

const pathKey = (path: string) => {
  const resolved = resolve(path)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function searchWithRg(ctx: SearchContext): Promise<SearchResult | null> {
  const { rt, files, pattern, literal, ignoreCase, multiline, context, limit, explicit } = ctx
  const rg = rt.rg
  if (!rg) return null
  const snapshots = new Map<string, { snap: Snapshot; cand: Candidate }>()
  let retained = 0
  const groups = new Map<string, { cand: Candidate; items: MultilineItem[] }>()
  let primary = 0
  let truncated = ctx.walkTruncated
  let stopped = false
  let entriesCapped = false
  const getSnap = (cand: Candidate): Snapshot | undefined => {
    const cached = snapshots.get(cand.abs)
    if (cached) return cached.snap
    try {
      if (!allowedFile(rt.workspace, uri(cand.abs))) return undefined
      const snap = snapshotText(cand.abs)
      if (!snap) return undefined
      retained += snap.size
      snapshots.set(cand.abs, { snap, cand })
      return snap
    } catch (error) {
      if (explicit && error instanceof WorkOpError && error.code === 'invalid_file') throw error
      return undefined
    }
  }
  const batches: Candidate[][] = []
  let batch: Candidate[] = []
  let bytes = 0
  for (const file of files) {
    const length = Buffer.byteLength(file.abs) + 3
    if (batch.length && bytes + length > 20000) {
      batches.push(batch)
      batch = []
      bytes = 0
    }
    batch.push(file)
    bytes += length
  }
  if (batch.length) batches.push(batch)
  const deadline = Date.now() + SEARCH_DEADLINE_MS
  for (const group of batches) {
    if (stopped) break
    if (Date.now() > deadline) throw new WorkOpError('failed', '搜索超时，请缩小范围。')
    rt.check()
    const map = new Map(group.map((file) => [pathKey(file.abs), file]))
    const args = [
      '--json',
      '--no-config',
      '--no-messages',
      '--no-ignore',
      '--sort=path',
      '--color',
      'never',
      ...(ignoreCase ? ['--ignore-case'] : []),
      ...(literal ? ['--fixed-strings'] : []),
      ...(multiline ? ['--multiline', '--multiline-dotall'] : []),
      '-e',
      pattern,
      '--',
      ...group.map((file) => file.abs)
    ]
    const result = await runRg(rg, args, rt, (msg) => {
      if (!msg || msg.type !== 'match') return
      const data = msg.data as Record<string, unknown> | undefined
      const pathText = (data?.path as Record<string, unknown> | undefined)?.text
      if (typeof pathText !== 'string') return
      const cand = map.get(pathKey(pathText))
      if (!cand) return
      if (primary >= limit || retained >= 32 * 1024 * 1024) {
        truncated = true
        stopped = true
        return 'stop'
      }
      const snap = getSnap(cand)
      if (!snap) return
      const lineNumber = typeof data?.line_number === 'number' ? data.line_number : 0
      const raw =
        typeof (data?.lines as Record<string, unknown> | undefined)?.text === 'string'
          ? ((data!.lines as Record<string, unknown>).text as string)
          : ''
      let text: string
      if (multiline) {
        const submatches = data?.submatches as { match?: { text?: unknown } }[] | undefined
        const exact = submatches?.[0]?.match?.text
        text = typeof exact === 'string' ? exact : stripTrailingEol(raw)
      } else {
        text = stripTrailingEol(raw)
      }
      const endLine = multiline ? lineNumber + text.split('\n').length - 1 : lineNumber
      let entry = groups.get(cand.rel)
      if (!entry) {
        entry = { cand, items: [] }
        groups.set(cand.rel, entry)
      }
      entry.items.push({ line: lineNumber, endLine, text })
      primary++
    })
    if (result.error) throw result.error
    if (result.cancelled) throw new WorkOpError('cancelled', CANCELLED)
    if (result.timedOut) throw new WorkOpError('failed', '搜索超时，请缩小范围。')
    if (result.failed) return null
    if (result.stopped) {
      stopped = true
      truncated = true
    }
  }
  const out = sink(truncated)
  const ordered = [...groups.values()].sort((a, b) =>
    a.cand.rel < b.cand.rel ? -1 : a.cand.rel > b.cand.rel ? 1 : 0
  )
  for (const group of ordered) {
    const snap = snapshots.get(group.cand.abs)?.snap
    if (!snap) continue
    group.items.sort((a, b) => a.line - b.line)
    const lines = linesOf(snap.text)
    const ok = multiline
      ? emitMultilineMatches(out, './' + group.cand.rel, lines, group.items, context)
      : emitLineMatches(
          out,
          './' + group.cand.rel,
          lines,
          group.items.map((item) => item.line - 1),
          context
        )
    if (!ok) {
      entriesCapped = true
      break
    }
  }
  if (entriesCapped) out.truncated = true
  return { matches: out.matches, truncated: out.truncated }
}

async function searchOp(args: Args, rt: WorkOpRuntime) {
  fields(
    args,
    ['path', 'pattern', 'glob', 'context', 'limit', 'ignoreCase', 'literal', 'multiline', 'type'],
    []
  )
  const hasPattern = args.pattern !== undefined
  const hasGlob = args.glob !== undefined
  if (!hasPattern && !hasGlob) throw invalidRequest('需要 pattern 或 glob。')
  if (hasPattern && (typeof args.pattern !== 'string' || !args.pattern))
    throw invalidRequest('pattern 需为非空字符串。')
  if (hasGlob && (typeof args.glob !== 'string' || !args.glob.trim()))
    throw invalidRequest('glob 需为非空字符串。')
  const pattern = hasPattern ? (args.pattern as string) : ''
  if (hasPattern && (pattern.includes('\0') || Buffer.from(pattern).toString() !== pattern))
    throw invalidRequest('pattern 需为有效的 UTF-8 文本。')
  if (
    hasGlob &&
    ((args.glob as string).includes('\0') || Buffer.from(args.glob as string).toString() !== args.glob)
  )
    throw invalidRequest('glob 需为有效的 UTF-8 文本。')
  const glob = buildGlob(hasGlob ? (args.glob as string) : undefined)
  const types = args.type === undefined ? undefined : typeExtensions(args.type)
  const context = intArg(args.context, 0, 0, MAX_CONTEXT, 'context')
  const limit = intArg(args.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT, 'limit')
  const ignoreCase = boolArg(args.ignoreCase, 'ignoreCase')
  const literal = boolArg(args.literal, 'literal')
  const multiline = boolArg(args.multiline, 'multiline')
  let startAbs = rt.workspace
  let startIsFile = false
  if (args.path !== undefined) {
    const resolved = resolveInRoot(rt.workspace, args.path, true)
    startAbs = resolved.abs
    if (startAbs !== rt.workspace) {
      let stat
      try {
        stat = lstatSync(startAbs, { throwIfNoEntry: false })
      } catch (error) {
        throw mapFsError(error)
      }
      if (!stat) throw fileNotFound('路径不存在。')
      if (stat.isDirectory()) startIsFile = false
      else if (stat.isFile()) {
        startIsFile = true
        if (!snapshotText(startAbs)) throw fileNotFound('路径不存在。')
      } else throw permissionDenied('路径不可用。')
    }
  }
  rt.check()
  const collected = collectFiles(rt, startAbs, startIsFile, glob, types)
  if (!hasPattern) {
    const out = sink(collected.truncated)
    for (const file of collected.files) {
      if (out.matches.length >= limit) {
        out.truncated = true
        break
      }
      if (!addMatch(out, { path: './' + file.rel })) break
    }
    return { matches: out.matches, truncated: out.truncated }
  }
  const { source, flags } = compileSearch(pattern, literal, ignoreCase, multiline)
  const ctx: SearchContext = {
    rt,
    files: collected.files,
    walkTruncated: collected.truncated,
    explicit: startIsFile,
    pattern,
    literal,
    ignoreCase,
    multiline,
    context,
    limit,
    source,
    flags
  }
  if (rt.rg) {
    const result = await searchWithRg(ctx)
    if (result) return result
  }
  return await searchWithNode(ctx)
}

export async function runWorkOp(name: string, args: unknown, rt: WorkOpRuntime): Promise<string> {
  try {
    rt.check()
    if (!isWorkOp(name)) throw invalidRequest('未知的工作机操作。')
    const input = checkArgs(args)
    let result: unknown
    switch (name) {
      case 'fs.read':
        result = await readOp(input, rt)
        break
      case 'fs.list':
        result = await listOp(input, rt)
        break
      case 'search':
        result = await searchOp(input, rt)
        break
      case 'fs.write':
        result = await writeOp(input, rt)
        break
      case 'fs.delete':
        result = await deleteOp(input, rt)
        break
      case 'shell':
        result = await shellOp(input, rt)
        break
    }
    return JSON.stringify(result)
  } catch (error) {
    const mapped = error instanceof WorkOpError ? error : mapFsError(error)
    return JSON.stringify({
      error: mapped.code,
      message: mapped.message,
      ...(mapped.detail && { detail: mapped.detail })
    })
  }
}

// 只在受信任的 Codex 二进制附近查找 rg，不搜索 PATH。找不到时使用保守的 Node 实现。
export function locateRg(binary: string): string | null {
  if (!binary || !isAbsolute(binary)) return null
  const name = process.platform === 'win32' ? 'rg.exe' : 'rg'
  const dir = dirname(binary)
  const candidates = [
    join(dir, 'codex-path', name),
    join(dir, '..', 'codex-path', name),
    join(dir, name),
    join(dir, '..', name)
  ]
  const seen = new Set<string>()
  for (const candidate of candidates) {
    try {
      const real = realpathSync.native(candidate)
      if (seen.has(real)) continue
      seen.add(real)
      const stat = statSync(real)
      if (!stat.isFile()) continue
      if (process.platform !== 'win32' && !(stat.mode & 0o111)) continue
      if (basename(real).toLowerCase() !== name.toLowerCase()) continue
      return real
    } catch {}
  }
  return null
}
