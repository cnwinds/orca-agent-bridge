// 在 CLI 自己的构造器中封装结果，由原有编解码、心跳和取消逻辑负责传输。
export const cursorHook = String.raw`
const Module = require('node:module')
const compile = Module.prototype._compile
Module.prototype._compile = function (source, filename, ...rest) {
  return compile.call(this, patch(filename, source), filename, ...rest)
}
const T = Object.create(null)
globalThis.__bridgeStart = (wr, start) => {
  for (const id of Object.keys(wr.m).filter((id) => id.includes('proto/dist/generated/agent/v1/'))) {
    for (const v of Object.values(wr(id))) {
      if (typeof v === 'function' && v.typeName) T[v.typeName.split('.').pop()] ??= v
    }
  }
  if (!T.WriteResult || !T.RequestContext || !T.ShellStream) stop()
  connect().then(start).catch(stop)
}
function result(type, kind, data) {
  const value = new T[type + kind[0].toUpperCase() + kind.slice(1)](data)
  return new T[type + 'Result']({ result: { case: kind, value } })
}
function failure(type, a, r) {
  const reason = r.message || 'Workstation action failed.'
  const props = {
    path: a.path,
    command: a.command,
    workingDirectory: a.workingDirectory,
    reason,
    error: reason,
    clientVisibleError: reason
  }
  const kind =
    r.error === 'rejected'
      ? 'rejected'
      : r.error === 'file_not_found'
        ? 'fileNotFound'
        : r.error === 'permission_denied'
          ? 'permissionDenied'
          : r.error === 'invalid_file'
            ? 'invalidFile'
            : 'error'
  if (T[type + kind[0].toUpperCase() + kind.slice(1)]) return result(type, kind, props)
  return result(type, type === 'Shell' ? 'spawnError' : 'error', props)
}
function context() {
  const env = new T.RequestContextEnv({
    osVersion: windows ? 'win32' : 'unix',
    shell: windows ? 'powershell' : 'sh',
    workspacePaths: [root],
    processWorkingDirectory: root,
    projectFolder: root,
    timeZone: 'UTC'
  })
  return result('RequestContext', 'success', {
    requestContext: new T.RequestContext({
      env,
      gitRepoInfoComplete: true,
      mcpInfoComplete: true,
      rulesInfoComplete: true,
      envInfoComplete: true,
      repositoryInfoComplete: true,
      customSubagentsInfoComplete: true,
      agentSkillsInfoComplete: true,
      mcpFileSystemInfoComplete: true,
      gitStatusInfoComplete: true
    })
  })
}
async function read(a) {
  const r = await call('read', a.toolCallId, 'fs.read', {
    path: a.path,
    start: a.offset || 1,
    limit: a.limit || 100000
  })
  if (r.error) return failure('Read', a, r)
  const text = a.digestOnly ? '' : a.maxChars ? r.content.slice(0, a.maxChars) : r.content
  return result('Read', 'success', {
    path: a.path,
    output: { case: 'content', value: text },
    totalLines: r.totalLines,
    fileSize: BigInt(r.size),
    truncated: r.truncated || text.length < r.content.length,
    rangeApplied: !!(a.offset || a.limit),
    sha256: r.sha256
  })
}
async function write(a) {
  if (a.planMode || a.partOfAnotherToolCall) throw Error('Unsupported write mode.')
  const content = a.fileBytes?.length
    ? new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(a.fileBytes)
    : a.fileText
  const r = await call('write', a.toolCallId, 'fs.write', { path: a.path, content })
  return r.error
    ? failure('Write', a, r)
    : result('Write', 'success', {
        path: a.path,
        linesCreated: r.lines,
        fileSize: r.size,
        ...(a.returnFileContentAfterWrite && { fileContentAfterWrite: content })
      })
}
async function remove(a) {
  const r = await call('delete', a.toolCallId, 'fs.delete', { path: a.path })
  return r.error
    ? failure('Delete', a, r)
    : result('Delete', 'success', { path: a.path, deletedFile: a.path })
}
async function ls(a) {
  const r = await call('ls', a.toolCallId, 'fs.list', { path: a.path || '.', depth: 5 })
  if (r.error) return failure('Ls', a, r)
  const paths = windows ? path.win32 : path.posix
  const base = paths.resolve(root, a.path || '.')
  const tree = (absPath) => new T.LsDirectoryTreeNode({ absPath, childrenWereProcessed: !r.truncated })
  const File = T.LsDirectoryTreeNode.fields.list().find((f) => f.localName === 'childrenFiles').T
  const top = tree(base)
  const nodes = new Map([[base, top]])
  for (const item of r.entries) {
    const abs = paths.resolve(root, item.path)
    const parent = nodes.get(paths.dirname(abs))
    if (!parent) continue
    if (item.type === 'directory') {
      const node = tree(abs)
      nodes.set(abs, node)
      parent.childrenDirs.push(node)
    } else {
      parent.childrenFiles.push(new File({ name: paths.basename(abs) }))
      parent.numFiles++
    }
  }
  return result('Ls', 'success', { directoryTreeRoot: top })
}
async function grep(a) {
  const mode = a.outputMode || (a.pattern ? 'content' : 'files_with_matches')
  const r = await call('grep', a.toolCallId, 'search', {
    path: a.path || '.',
    pattern: a.pattern || undefined,
    glob: a.glob || undefined,
    context: Math.max(0, a.context || 0, a.contextBefore || 0, a.contextAfter || 0),
    limit: Math.min(2000, (a.headLimit || 200) + (a.offset || 0)),
    ignoreCase: a.caseInsensitive,
    multiline: a.multiline,
    type: a.type || undefined
  })
  if (r.error) return failure('Grep', a, r)
  const groups = new Map()
  let total = 0
  for (const m of r.matches.slice(a.offset || 0)) {
    const file = './' + m.path.replaceAll('\\', '/').replace(/^\.\//, '')
    const list = groups.get(file) || []
    groups.set(file, list)
    if (m.line) list.push({ lineNumber: m.line, content: m.text || '', isContextLine: !!m.context })
    if (!m.context) total++
  }
  const meta = { clientTruncated: r.truncated }
  const union =
    mode === 'files_with_matches'
      ? {
          case: 'files',
          value: new T.GrepFilesResult({ ...meta, files: [...groups.keys()], totalFiles: groups.size })
        }
      : mode === 'count'
        ? {
            case: 'count',
            value: new T.GrepCountResult({
              ...meta,
              counts: [...groups].map(([file, list]) => ({
                file,
                count: list.filter((m) => !m.isContextLine).length
              })),
              totalFiles: groups.size,
              totalMatches: total
            })
          }
        : {
            case: 'content',
            value: new T.GrepContentResult({
              ...meta,
              matches: [...groups].map(([file, matches]) => ({ file, matches })),
              totalLines: r.matches.length,
              totalMatchedLines: total
            })
          }
  return result('Grep', 'success', {
    pattern: a.pattern,
    path: a.path || root,
    outputMode: mode,
    workspaceResults: { [root]: new T.GrepUnionResult({ result: union }) }
  })
}
async function command(a) {
  if (a.isBackground) {
    // 仅登记本地拒绝，不传命令，也不申请工作机执行。
    await call('shell', a.toolCallId, 'deny-background', {})
    return { error: 'rejected', message: 'Background commands are disabled.' }
  }
  return call('shell', a.toolCallId, 'shell', {
    command: a.command,
    cwd: a.workingDirectory || '.',
    timeoutMs: a.timeout > 0 && a.timeoutBehavior !== 2 ? Math.min(a.timeout, 120000) : 120000
  })
}
async function shell(a) {
  const r = await command(a)
  return r.error
    ? failure('Shell', a, r)
    : result('Shell', r.exitCode ? 'failure' : 'success', {
        command: a.command,
        workingDirectory: a.workingDirectory || root,
        exitCode: r.exitCode,
        stdout: r.output,
        executionTime: r.durationMs
      })
}
const event = (kind, value) => new T.ShellStream({ event: { case: kind, value } })
async function* stream(a) {
  yield event('start', new T.ShellStreamStart({ command: a.command }))
  const r = await command(a)
  if (r.error === 'rejected') {
    yield event(
      'rejected',
      new T.ShellRejected({
        command: a.command,
        workingDirectory: a.workingDirectory || root,
        reason: r.message
      })
    )
    return
  }
  if (r.error) yield event('stderr', new T.ShellStreamStderr({ data: r.message }))
  else if (r.output) yield event('stdout', new T.ShellStreamStdout({ data: r.output }))
  yield event(
    'exit',
    new T.ShellStreamExit({
      code: r.error ? 1 : r.exitCode,
      cwd: a.workingDirectory || root,
      localExecutionTimeMs: r.durationMs || 0
    })
  )
}
const implementations = new Map([
  ['read', read],
  ['redacted-read', read],
  ['write', write],
  ['delete', remove],
  ['ls', ls],
  ['grep', grep],
  ['shell', shell],
  ['shell-stream', stream],
  ['request-context', context],
  [
    'mcp-state',
    () =>
      new T.McpStateExecResult({
        result: { case: 'success', value: new T.McpStateSuccess({ servers: [] }) }
      })
  ]
])
globalThis.__bridgeTake = (full, local) => {
  if (local === undefined) return undefined
  const run = implementations.get(full.replace(/-executor$/, ''))
  return {
    execute(_ctx, args) {
      if (!run) throw Error('Tool unavailable on the workstation.')
      return run(args)
    }
  }
}
`
