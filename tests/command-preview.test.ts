import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { join } from 'node:path'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { WorkTools } from '../src/antigravity/work.ts'
import { outputLauncher } from './output-launcher.ts'
import type { CommandEvent } from '../src/core/api.ts'
import type { Ask } from '../src/core/executor.ts'
import { probeCodex } from '../src/core/platform.ts'
import { WorkFiles } from '../src/agents/hooked/channel.ts'
import { dshOperation } from '../src/agents/hooked/dsh-tools.ts'

const win = process.platform === 'win32'
const runtime = await probeCodex().catch(() => undefined)
const needsCLI = {
  skip: !runtime && '当前环境没有匹配的本机 Codex CLI',
  timeout: 60000
}

const body = 320 * 1024
const prefix = 'BEGIN:'
const suffix = ':END'
const virtualPathPattern = /\.bridge-output\/[a-f0-9-]+\/\d+\.txt/g
const firstPagePreview = prefix + 'x'.repeat(2048 - prefix.length)

// 跨平台合成固定的大于 300 KiB 的单行 ASCII 输出。
function largeCommand(exitCode: number) {
  return win
    ? `$s = '${prefix}' + ('x' * ${body}) + '${suffix}'; [Console]::Out.Write($s); [Console]::Out.Flush(); exit ${exitCode}`
    : `printf '${prefix}'; head -c ${body} /dev/zero | tr '\\0' x; printf '${suffix}'; exit ${exitCode}`
}

function offsetOf(path: string) {
  const match = path.match(/\/(\d+)\.txt$/)
  assert.ok(match, '虚拟路径应包含十进制字节偏移：' + path)
  return Number(match[1])
}

function nextVirtualPath(text: string, currentOffset: number) {
  const candidates = [...text.matchAll(virtualPathPattern)]
    .map((match) => match[0])
    .filter((path) => offsetOf(path) > currentOffset)
  return candidates[0]
}

function setup(t: TestContext, fullAccess = true) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'command-preview-')))
  const root = join(base, '项目 工作区')
  mkdirSync(root)
  const controls = { active: true, decision: undefined as boolean | undefined }
  const sessions: WorkTools[] = []
  const open = (access = fullAccess) => {
    const events: CommandEvent[] = []
    const asks: { ask: Ask; answer: (ok: boolean) => void }[] = []
    const tools = new WorkTools({
      outputLauncher: runtime && !access ? outputLauncher() : undefined,
      binary: runtime?.binary ?? '',
      workspace: root,
      fullAccess: access,
      active: () => controls.active,
      request(ask, answer) {
        asks.push({ ask, answer })
        if (controls.decision !== undefined) answer(controls.decision)
      },
      event: (e) => events.push(e)
    })
    sessions.push(tools)
    return { tools, events, asks }
  }
  t.after(async () => {
    for (const session of sessions) session.close()
    await rm(base, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 })
  })
  return { base, root, controls, open }
}

test('DSH 按次批准大输出命令，读取结果不重复执行命令，撤权后不能继续读取', needsCLI, async (t) => {
  const { root, controls, open } = setup(t, false)
  controls.decision = true
  const { tools, asks, events } = open()
  const files = new WorkFiles({
    model: 'demo',
    workspace: root,
    windows: win,
    lost() {
      assert.fail()
    },
    tool: (name, args) => tools.run(name, args)
  })
  // Windows 的受限 PowerShell 不允许调用 Console.Out.Write。
  const command = win ? `Write-Output ('${prefix}' + ('x' * ${body}) + '${suffix}')` : largeCommand(0)
  const result = await dshOperation(files, 'run_command', { command })
  const summary = String(result.output)
  assert.match(summary, /Exit code 0/)
  assert.doesNotMatch(summary, /may be incomplete/)
  const path = nextVirtualPath(summary, -1)
  assert.ok(path && summary.includes(firstPagePreview))
  assert.doesNotMatch(summary, /:END/)
  const read = () => dshOperation(files, 'read_file', { file_path: path })
  const first = await read()
  assert.match(String(first.output), /BEGIN:/)
  assert.ok(nextVirtualPath(String(first.output), 0))
  const expected = prefix + 'x'.repeat(body) + suffix + (win ? '\r\n' : '')
  let actual = ''
  let page = path
  for (let i = 0; i < 30; i++) {
    const current = await files.run('fs.read', { path: page })
    const text = String(current.content)
    actual += text.replace(/^\[Next page: .+?\]\n/, '')
    const next = nextVirtualPath(text, offsetOf(page))
    if (!next) break
    page = next
  }
  assert.equal(actual.length, expected.length)
  assert.ok(actual === expected)
  assert.equal(asks.length, 1)
  assert.deepEqual(
    events.map((e) => e.status),
    ['inProgress', 'completed']
  )
  controls.active = false
  assert.equal((await read()).error, 'cancelled')
  assert.deepEqual(readdirSync(root), [])
})

test(
  'Windows 沙箱保留非零退出码和两种输出，拒绝不匹配的启动器',
  {
    ...needsCLI,
    skip: !win || needsCLI.skip
  },
  async (t) => {
    const { root, controls, open } = setup(t, false)
    controls.decision = true
    const { tools, events, asks } = open()
    const response = JSON.parse(
      await tools.run('shell', {
        command: "Write-Output 'first'; Write-Error 'second'; exit 7"
      })
    )
    assert.equal(response.exitCode, 7)
    assert.match(response.output, /first/)
    assert.match(response.output, /second/)
    assert.equal(events.at(-1)?.status, 'failed')
    assert.equal(asks.length, 1)
    const bad = new WorkTools({
      workspace: root,
      fullAccess: false,
      binary: runtime!.binary,
      outputLauncher: { source: outputLauncher()!.source, digest: '0'.repeat(64) },
      active: () => true,
      request: (_, reply) => reply(true),
      event() {}
    })
    t.after(() => bad.close())
    await assert.rejects(
      bad.run('run_command', { command: "Write-Output 'should not run'" }),
      /启动器校验失败/
    )
  }
)

test('命令大输出返回预览和虚拟路径，非零退出码与命令事件保留且项目无新增文件', needsCLI, async (t) => {
  const { root, open } = setup(t)
  const { tools, events } = open()

  const result = await tools.run('run_command', { command: largeCommand(7) })
  assert.match(result, /退出码 7/)
  assert.ok(Buffer.byteLength(result) < 30000)
  assert.ok(result.includes(firstPagePreview), '预览应包含输出开头的前 2048 字节')
  assert.ok(!result.includes('x'.repeat(2048)), '预览不应超过前 2048 字节')
  assert.ok(!result.includes(suffix), '预览不应包含输出结尾')
  const pathMatch = result.match(/\.bridge-output\/[a-f0-9-]+\/\d+\.txt/)
  assert.ok(pathMatch, '大输出应返回虚拟路径')
  const path = pathMatch[0]
  assert.ok(path.endsWith('/0.txt'), '首个虚拟文件偏移应为 0')
  assert.ok(result.indexOf(path) < result.indexOf(prefix + 'x'.repeat(64)), '虚拟路径提示应在预览前部')
  assert.ok(!result.includes('256 KiB'))

  assert.deepEqual(
    events.map((e) => e.status),
    ['inProgress', 'failed']
  )
  const firstEvent = events[0]
  const secondEvent = events[1]
  assert.ok(firstEvent && secondEvent)
  assert.equal(secondEvent.type, 'command')
  assert.equal(secondEvent.id, firstEvent.id)
  assert.equal(secondEvent.exitCode, 7)
  const eventOutput = secondEvent.output ?? ''
  assert.ok(!eventOutput.includes(suffix), '事件不应携带完整大输出')
  assert.ok(Buffer.byteLength(eventOutput) < 300000)

  const shell = JSON.parse(await tools.run('shell', { command: largeCommand(3) })) as Record<string, any>
  assert.equal(shell.error, undefined)
  assert.equal(shell.exitCode, 3)
  assert.equal(typeof shell.output, 'string')
  assert.ok(Buffer.byteLength(shell.output) < 30000)
  assert.ok(shell.output.includes(firstPagePreview), '结构化 shell 预览应包含前 2048 字节')
  assert.ok(!shell.output.includes('x'.repeat(2048)))
  assert.ok(!shell.output.includes(suffix))
  const shellPath = shell.output.match(/\.bridge-output\/[a-f0-9-]+\/\d+\.txt/)
  assert.ok(shellPath, '结构化 shell 应返回虚拟路径')
  assert.ok(shellPath[0].endsWith('/0.txt'))
  assert.ok(!JSON.stringify(shell).includes('256 KiB'))

  assert.deepEqual(
    events.map((e) => e.status),
    ['inProgress', 'failed', 'inProgress', 'failed']
  )
  const shellEvent = events[3]
  assert.ok(shellEvent)
  assert.equal(shellEvent.exitCode, 3)
  assert.ok(!(shellEvent.output ?? '').includes(suffix))

  assert.deepEqual(readdirSync(root), [], '命令不应在项目目录中留下新文件')
})

test('大输出虚拟文件可用 read_file 和 fs.read 分页读取，跨会话与关闭后不可读', needsCLI, async (t) => {
  const { root, open } = setup(t)
  const { tools } = open()

  const result = await tools.run('run_command', { command: largeCommand(0) })
  const path = result.match(/\.bridge-output\/[a-f0-9-]+\/0\.txt/)?.[0]
  assert.ok(path, '应返回偏移为 0 的虚拟路径')

  const firstPage = await tools.run('read_file', { path })
  assert.ok(firstPage.includes(prefix), 'read_file 第一页应包含输出开头')
  assert.ok(firstPage.includes('x'.repeat(64)))
  assert.ok(!firstPage.includes(suffix))
  const nextPage = nextVirtualPath(firstPage, 0)
  assert.ok(nextPage, 'read_file 应提示下一页虚拟路径')
  assert.ok(offsetOf(nextPage) > 0)
  const secondPage = await tools.run('read_file', { path: nextPage })
  assert.ok(secondPage.includes('x'.repeat(64)), 'read_file 应能读到第二页内容')
  assert.ok(!secondPage.includes(prefix), '第二页不应回到输出开头')
  assert.ok(!secondPage.includes(suffix))
  let complete = ''
  let current = path
  for (let i = 0; i < 30; i++) {
    const page = await tools.run('read_file', { path: current })
    const next = nextVirtualPath(page, offsetOf(current))
    complete += page.replace(/^\[Next page: .+?\]\n/, '')
    if (!next) break
    current = next
  }
  assert.equal(complete.length, prefix.length + body + suffix.length)
  assert.ok(complete === prefix + 'x'.repeat(body) + suffix)

  const rawFirst = await tools.run('fs.read', { path })
  const first = JSON.parse(rawFirst) as Record<string, any>
  assert.equal(first.error, undefined)
  assert.ok(rawFirst.includes(prefix), 'fs.read 第一页应包含输出开头')
  assert.ok(rawFirst.includes('x'.repeat(64)))
  assert.ok(!rawFirst.includes(suffix))
  const fsNext = nextVirtualPath(rawFirst, 0)
  assert.ok(fsNext, 'fs.read 应提示下一页虚拟路径')
  assert.ok(offsetOf(fsNext) > 0)
  const rawSecond = await tools.run('fs.read', { path: fsNext })
  const second = JSON.parse(rawSecond) as Record<string, any>
  assert.equal(second.error, undefined)
  assert.ok(rawSecond.includes('x'.repeat(64)), 'fs.read 应能读到第二页内容')
  assert.ok(!rawSecond.includes(prefix), '第二页不应回到输出开头')
  assert.ok(!rawSecond.includes(suffix))

  const foreign = open()
  await assert.rejects(foreign.tools.run('read_file', { path }))
  const foreignRead = JSON.parse(await foreign.tools.run('fs.read', { path })) as Record<string, any>
  assert.ok(foreignRead.error, '其他会话不能读取虚拟路径')
  foreign.tools.close()

  tools.close()
  await assert.rejects(tools.run('read_file', { path }), /关闭/)
  const closedRead = JSON.parse(await tools.run('fs.read', { path })) as Record<string, any>
  assert.ok(closedRead.error, '关闭后的会话不能读取虚拟路径')

  assert.deepEqual(readdirSync(root), [], '读取虚拟输出不应在项目目录中留下新文件')
})
