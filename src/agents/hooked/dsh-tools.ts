import type { Dispatch, WorkFiles } from './channel.ts'
import type { Packet } from '../process-chat.ts'
import { parsePatch, updateText } from './patch.ts'

const keys: Record<string, string[]> = {
  read_file: ['file_path', 'target_file', 'offset', 'limit'],
  list_dir: ['target_directory', 'depth', 'ignore_globs'],
  glob_path: ['pattern', 'target_directory', 'path'],
  grep_content: [
    'pattern',
    'path',
    'glob',
    'output_mode',
    '-B',
    '-A',
    '-C',
    '-n',
    '-i',
    'type',
    'multiline',
    'head_limit',
    'offset',
    'context'
  ],
  write_file: ['file_path', 'path', 'content'],
  edit_file: ['file_path', 'old_string', 'new_string', 'replace_all'],
  delete_file: ['file_path'],
  apply_patch: ['input'],
  run_command: [
    'command',
    'cwd',
    'run_in_background',
    'timeout',
    'description',
    'timeout_ms',
    'working_directory',
    'is_background',
    'explanation'
  ]
}
export const dshNames = Object.keys(keys)
const refused = { error: 'rejected', message: 'Unsupported workstation action or parameters.' }
const ok = (output: string, metadata: Packet = {}) => ({ output, metadata })
function integer(value: unknown, fallback: number) {
  if (value === undefined) return fallback
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  if (!Number.isSafeInteger(value)) throw Error()
  return Number(value)
}
function bool(value: unknown) {
  if (value === true || value === 'true') return true
  if (value === false || value === 'false' || value === undefined) return false
  throw Error()
}
async function write(files: WorkFiles, path: string, content: string) {
  const r = await files.run('fs.write', { path, content })
  return r.error ? r : ok('Write file success', { state: 'completed' })
}
export const dshOperation: Dispatch = async (files, name, a) => {
  if (!Object.hasOwn(keys, name) || Object.keys(a).some((k) => !keys[name].includes(k))) return refused
  const path = a.file_path ?? a.target_file ?? a.path
  if (name === 'run_command') {
    if (bool(a.run_in_background) || bool(a.is_background)) return refused
    const r = await files.run('shell', {
      command: a.command,
      cwd: a.cwd ?? a.working_directory ?? '.',
      timeoutMs: integer(a.timeout_ms ?? a.timeout, 120000)
    })
    return r.error
      ? r
      : ok('Exit code ' + r.exitCode + '\n' + r.output, {
          state: r.exitCode ? 'failed' : 'completed',
          exitCode: r.exitCode,
          output: r.output
        })
  }
  if (name === 'list_dir') {
    if (a.ignore_globs && (!Array.isArray(a.ignore_globs) || a.ignore_globs.length)) return refused
    const r = await files.run('fs.list', { path: a.target_directory || '.', depth: integer(a.depth, 2) })
    if (r.error) return r
    const items = r.entries as { path: string; type: string }[]
    return ok(
      items.map((e) => e.path + (e.type === 'directory' ? '/' : '')).join('\n') +
        (r.truncated ? '\n[truncated]' : ''),
      { totalCount: items.length, isTruncated: r.truncated }
    )
  }
  if (name === 'glob_path' || name === 'grep_content') {
    const glob = name === 'glob_path'
    const offset = integer(a.offset, 0)
    const count = integer(a.head_limit, 100)
    if (offset < 0 || offset >= 2000 || count < 0) return refused
    const r = await files.run('search', {
      path: a.path || a.target_directory || '.',
      glob: glob ? a.pattern : a.glob,
      pattern: glob ? undefined : a.pattern,
      limit: Math.min(2000, (count || 200) + offset),
      type: a.type,
      ignoreCase: bool(a['-i']),
      multiline: bool(a.multiline),
      context: Math.max(...['context', '-A', '-B', '-C'].map((k) => integer(a[k], 0)))
    })
    if (r.error) return r
    const hits = (
      r.matches as { path: string; line?: number; text?: string; context?: boolean }[]
    ).slice(offset)
    const unique = [...new Set(hits.map((m) => m.path))]
    const mode = a.output_mode ?? 'files_with_matches'
    const output =
      glob || mode === 'files_with_matches'
        ? unique
        : mode === 'count'
          ? unique.map((file) => file + ':' + hits.filter((m) => m.path === file && !m.context).length)
          : hits.map((m) => m.path + ':' + (bool(a['-n'] ?? true) ? m.line + ':' : '') + m.text)
    return ok((output.join('\n') || 'No matches') + (r.truncated ? '\n[truncated]' : ''), {
      relevantFiles: unique.map((path) => ({ path }))
    })
  }
  if (name === 'apply_patch') {
    if (typeof a.input !== 'string' || Buffer.byteLength(a.input) > 1024 * 1024) return refused
    const patches = parsePatch(a.input)
    if (
      !patches.length ||
      patches.length > 32 ||
      new Set(patches.map((p) => files.key(p.path))).size !== patches.length
    )
      return refused
    const staged = []
    for (const p of patches) {
      if (p.kind === 'add') {
        const check = await files.run('fs.read', { path: p.path, limit: 1 })
        if (check.error !== 'file_not_found')
          return { error: 'conflict', message: 'Patch target is unavailable.' }
        staged.push({ path: p.path, content: p.content })
      } else {
        const original = await files.original(p.path)
        staged.push({ path: p.path, content: p.kind === 'delete' ? undefined : updateText(original, p) })
      }
    }
    const changes: string[] = []
    for (const { path, content } of staged) {
      const result =
        content === undefined
          ? await files.run('fs.delete', { path })
          : await files.run('fs.write', { path, content })
      if (result.error)
        return {
          ...result,
          message: String(result.message) + ' Applied before failure: ' + JSON.stringify(changes)
        }
      changes.push(path)
    }
    return ok('Applied patch to ' + changes.join(', '), { changes })
  }
  if (typeof path !== 'string' || !path) return refused
  if (name === 'read_file') {
    const start = integer(a.offset, 1) || 1
    const r = await files.run('fs.read', { path, start, limit: integer(a.limit, 2000) })
    if (r.error) return r
    const lines = String(r.content)
      .replace(/\r?\n$/, '')
      .split(/\r?\n/)
    const output = lines.map((line, i) => String(start + i).padStart(6) + '→' + line).join('\n')
    return ok(output + (r.truncated ? '\n[truncated]' : ''), {
      startLine: start,
      endLine: start + lines.length - 1,
      totalLines: r.totalLines
    })
  }
  if (name === 'delete_file') {
    const r = await files.run('fs.delete', { path })
    return r.error ? r : ok('Deleted ' + path, { state: 'completed' })
  }
  if (name === 'write_file' && typeof a.content === 'string') return write(files, path, a.content)
  if (name === 'edit_file') {
    const { old_string: before, new_string: after } = a
    if (typeof before !== 'string' || !before || typeof after !== 'string') return refused
    const text = await files.original(path)
    const all = bool(a.replace_all)
    if (!text.includes(before) || (!all && text.indexOf(before) !== text.lastIndexOf(before)))
      return { error: 'conflict', message: 'Expected a unique match. Read the file again.' }
    return write(
      files,
      path,
      all ? text.replaceAll(before, () => after) : text.replace(before, () => after)
    )
  }
  return refused
}
