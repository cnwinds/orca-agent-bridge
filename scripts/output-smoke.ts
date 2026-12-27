// Linux 命令大输出验收。只使用传入的 Codex 绝对路径和临时项目，不读取本机配置。
import { strict as assert } from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { WorkTools } from '../src/antigravity/work.ts'
import { WorkFiles } from '../src/agents/hooked/channel.ts'
import { dshOperation } from '../src/agents/hooked/dsh-tools.ts'
import type { CommandEvent } from '../src/core/api.ts'

const lines = 4500
const lineBytes = 76
const minBytes = 320 * 1024
const previewBytes = 2048
const failureExit = 7
const failureOutput = 'error-line-1\nerror-line-2\n'
const outputCommand = `i=0; while [ "$i" -lt ${lines} ]; do printf 'LINE-%05d-ABCDEFGHIJKLMNOPQRSTUVWXYZ-abcdefghijklmnopqrstuvwxyz-0123456789\\n' "$i"; i=$((i+1)); done`
const failureCommand = "printf 'error-line-1\\nerror-line-2\\n'; exit 7"
const virtualPath =
  /\.bridge-output\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(?:0|[1-9]\d{0,7})\.txt/g
const nextPage =
  /^\[Next page: (\.bridge-output\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(0|[1-9]\d{0,7})\.txt)\]\n/

class SmokeFailure extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.code = code
  }
}

function ensure(condition: unknown, code: string): asserts condition {
  assert.ok(condition, code)
}

async function phase<T>(code: string, work: () => Promise<T> | T): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof SmokeFailure) throw error
    if (
      error instanceof Error &&
      error.name === 'AssertionError' &&
      /^[A-Z][A-Z0-9_]*$/.test(error.message)
    )
      throw new SmokeFailure(error.message)
    throw new SmokeFailure(code)
  }
}

function failureCode(error: unknown) {
  if (error instanceof SmokeFailure) return error.code
  if (
    error instanceof Error &&
    error.name === 'AssertionError' &&
    /^[A-Z][A-Z0-9_]*$/.test(error.message)
  )
    return error.message
  return 'INTERNAL'
}

function packet(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function patternLine(index: number) {
  return (
    'LINE-' +
    String(index).padStart(5, '0') +
    '-ABCDEFGHIJKLMNOPQRSTUVWXYZ-abcdefghijklmnopqrstuvwxyz-0123456789\n'
  )
}

function createSession(binary: string, workspace: string) {
  const events: CommandEvent[] = []
  let approvals = 0
  let lost = false
  const tools = new WorkTools({
    binary,
    workspace,
    fullAccess: true,
    active: () => true,
    rg: null,
    request: (_ask, answer) => {
      approvals++
      answer(false)
    },
    event: (event) => events.push(event)
  })
  const files = new WorkFiles({
    model: 'output-smoke',
    workspace,
    windows: false,
    lost: () => {
      lost = true
    },
    tool: (name, args) => tools.run(name, args)
  })
  return {
    tools,
    files,
    events,
    state: () => ({ approvals, lost })
  }
}

async function main() {
  ensure(process.platform === 'linux', 'PLATFORM')
  const binary = process.argv[2]
  ensure(typeof binary === 'string' && isAbsolute(binary) && !binary.includes('\0'), 'INPUT')
  const info = await phase('BINARY', async () => statSync(binary))
  ensure(info.isFile() && (info.mode & 0o111) !== 0, 'BINARY')

  const expected = Buffer.from(
    Array.from({ length: lines }, (_, index) => patternLine(index)).join(''),
    'ascii'
  )
  ensure(expected.length === lines * lineBytes && expected.length >= minBytes, 'PATTERN')

  const base = await phase('TMP', async () =>
    realpathSync.native(mkdtempSync(join(tmpdir(), 'output-smoke-')))
  )
  const root = join(base, 'project')
  const sessions: ReturnType<typeof createSession>[] = []
  let failed = false
  let failure: unknown
  let metrics: { bytes: number; lines: number; pages: number } | undefined
  try {
    await phase('TMP', async () => mkdirSync(root))
    const main = createSession(binary, root)
    sessions.push(main)

    const largePacket = await phase('LARGE_RUN', async () =>
      dshOperation(main.files, 'run_command', { command: outputCommand })
    )
    ensure(largePacket.error === undefined, 'LARGE_ERROR')
    ensure(typeof largePacket.output === 'string', 'LARGE_OUTPUT')
    const largeOutput = largePacket.output
    ensure(largeOutput.startsWith('Exit code 0\n'), 'LARGE_EXIT')
    const metadata = packet(largePacket.metadata)
    ensure(metadata, 'LARGE_METADATA')
    ensure(metadata.state === 'completed', 'LARGE_STATE')
    ensure(metadata.exitCode === 0, 'LARGE_EXIT')
    ensure(typeof metadata.output === 'string', 'LARGE_METADATA')
    const preview = metadata.output
    ensure(largeOutput === 'Exit code 0\n' + preview, 'LARGE_OUTPUT')
    ensure(Buffer.byteLength(preview, 'utf8') < 30_000, 'PREVIEW_SIZE')
    ensure(preview.includes('[Output: ' + expected.length + ' bytes]'), 'PREVIEW_HEADER')
    const firstPreview = expected.subarray(0, previewBytes).toString('ascii')
    ensure(preview.endsWith(firstPreview), 'PREVIEW_START')
    ensure(!preview.includes(patternLine(lines - 1)), 'PREVIEW_END')
    const paths = [...preview.matchAll(virtualPath)].map((match) => match[0])
    ensure(paths.length >= 1, 'PREVIEW_PATH')
    const firstPath = paths[0]!
    ensure(firstPath.endsWith('/0.txt'), 'PREVIEW_PATH')
    ensure(preview.indexOf(firstPath) < preview.indexOf(firstPreview), 'PREVIEW_PATH')
    const sessionId = firstPath.split('/')[1]
    ensure(typeof sessionId === 'string' && sessionId.length > 0, 'PREVIEW_PATH')

    ensure(main.events.length === 2, 'LARGE_EVENT')
    const started = main.events[0]
    const finished = main.events[1]
    ensure(started, 'LARGE_EVENT')
    ensure(finished, 'LARGE_EVENT')
    ensure(started.type === 'command' && finished.type === 'command', 'LARGE_EVENT')
    ensure(started.status === 'inProgress', 'LARGE_EVENT')
    ensure(finished.status === 'completed', 'LARGE_EVENT')
    ensure(started.id === finished.id && started.id.length > 0, 'LARGE_EVENT')
    ensure(finished.exitCode === 0, 'LARGE_EVENT')
    ensure(finished.output === preview, 'LARGE_EVENT')

    const chunks: Buffer[] = []
    let currentPath = firstPath
    let offset = 0
    let pages = 0
    for (;;) {
      ensure(pages < 64, 'PAGE_LIMIT')
      pages++
      const page = await phase('READ_PAGE', async () => main.files.run('fs.read', { path: currentPath }))
      ensure(page.error === undefined, 'READ_ERROR')
      ensure(typeof page.content === 'string', 'READ_CONTENT')
      ensure(page.truncated === false, 'READ_TRUNCATED')
      let content = page.content
      let next: string | undefined
      const match = nextPage.exec(content)
      if (match) {
        ensure(match[2] === sessionId, 'NEXT_ID')
        content = content.slice(match[0].length)
        const nextOffset = Number(match[3])
        const chunkBytes = Buffer.byteLength(content, 'utf8')
        ensure(nextOffset === offset + chunkBytes && nextOffset > offset, 'NEXT_OFFSET')
        next = match[1]
      } else {
        ensure(!content.startsWith('[Next page: '), 'NEXT_FORMAT')
      }
      const chunk = Buffer.from(content, 'utf8')
      ensure(chunk.length > 0, 'READ_CONTENT')
      chunks.push(chunk)
      offset += chunk.length
      if (!next) break
      currentPath = next
    }
    ensure(pages > 1, 'PAGES')
    ensure(offset === expected.length, 'BYTES_LENGTH')
    const actual = Buffer.concat(chunks)
    ensure(actual.length === expected.length, 'BYTES_LENGTH')
    ensure(actual.equals(expected), 'BYTES_CONTENT')
    ensure(actual.length >= minBytes, 'BYTES_MIN')

    const failurePacket = await phase('FAIL_RUN', async () =>
      dshOperation(main.files, 'run_command', { command: failureCommand })
    )
    ensure(failurePacket.error === undefined, 'FAIL_ERROR')
    ensure(typeof failurePacket.output === 'string', 'FAIL_OUTPUT')
    const failedOutput = failurePacket.output
    ensure(failedOutput === 'Exit code ' + failureExit + '\n' + failureOutput, 'FAIL_OUTPUT')
    const failureMeta = packet(failurePacket.metadata)
    ensure(failureMeta, 'FAIL_METADATA')
    ensure(failureMeta.state === 'failed', 'FAIL_STATE')
    ensure(failureMeta.exitCode === failureExit, 'FAIL_EXIT')
    ensure(failureMeta.output === failureOutput, 'FAIL_OUTPUT')
    ensure(!failedOutput.includes('.bridge-output/'), 'FAIL_OUTPUT')
    const failureEvents = main.events.slice(2)
    ensure(failureEvents.length === 2, 'FAIL_EVENT')
    const failStart = failureEvents[0]
    const failEnd = failureEvents[1]
    ensure(failStart, 'FAIL_EVENT')
    ensure(failEnd, 'FAIL_EVENT')
    ensure(failStart.type === 'command' && failEnd.type === 'command', 'FAIL_EVENT')
    ensure(failStart.status === 'inProgress', 'FAIL_EVENT')
    ensure(failEnd.status === 'failed', 'FAIL_EVENT')
    ensure(failEnd.exitCode === failureExit, 'FAIL_EVENT')
    ensure(failStart.id === failEnd.id && failEnd.id.length > 0, 'FAIL_EVENT')
    ensure(failEnd.output === failureOutput, 'FAIL_EVENT')

    const foreign = createSession(binary, root)
    sessions.push(foreign)
    const foreignRead = await phase('ISOLATION_READ', async () =>
      foreign.files.run('fs.read', { path: firstPath })
    )
    ensure(foreignRead.error === 'file_not_found', 'ISOLATION')
    ensure(foreignRead.content === undefined, 'ISOLATION')

    ensure(readdirSync(root).length === 0, 'PROJECT_DIRTY')
    const mainState = main.state()
    const foreignState = foreign.state()
    ensure(mainState.approvals === 0 && foreignState.approvals === 0, 'APPROVAL')
    ensure(!mainState.lost && !foreignState.lost, 'SESSION_LOST')
    ensure(foreign.events.length === 0, 'EVENTS')
    metrics = { bytes: actual.length, lines, pages }
  } catch (error) {
    failed = true
    failure = error
  }
  for (const session of sessions) session.tools.close()
  let cleanupFailed = false
  try {
    await rm(base, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 })
  } catch {
    cleanupFailed = true
  }
  if (failed) throw failure
  if (cleanupFailed) throw new SmokeFailure('CLEANUP')
  ensure(metrics, 'INTERNAL')
  return metrics
}

let result = 'FAIL INTERNAL'
try {
  const metrics = await main()
  result =
    'PASS bytes=' +
    metrics.bytes +
    ' lines=' +
    metrics.lines +
    ' pages=' +
    metrics.pages +
    ' failure_exit=' +
    failureExit +
    ' isolation=ok'
} catch (error) {
  result = 'FAIL ' + failureCode(error)
  process.exitCode = 1
}
console.log(result)
