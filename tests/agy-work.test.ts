import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { join } from 'node:path'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { WorkTools } from '../src/antigravity/work.ts'
import { outputLauncher } from './output-launcher.ts'
import type { CommandEvent } from '../src/core/api.ts'
import type { Ask } from '../src/core/executor.ts'
import { probeCodex } from '../src/core/platform.ts'

const win = process.platform === 'win32'
const runtime = await probeCodex().catch(() => undefined)
const needsCLI = { skip: !runtime && '当前环境没有匹配的本机 Codex CLI', timeout: 25000 }
function setup(t: TestContext, fullAccess = false) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'agy-work-')))
  const root = join(base, '项目 工作区')
  mkdirSync(root)
  const controls = { active: true, decision: undefined as boolean | undefined }
  const asks: { ask: Ask; answer: (ok: boolean) => void }[] = []
  const events: CommandEvent[] = []
  const tools = new WorkTools({
    outputLauncher: runtime && !fullAccess ? outputLauncher() : undefined,
    binary: runtime?.binary ?? '',
    workspace: root,
    fullAccess,
    active: () => controls.active,
    request(ask, answer) {
      asks.push({ ask, answer })
      if (controls.decision !== undefined) answer(controls.decision)
    },
    event: (e) => events.push(e)
  })
  t.after(async () => {
    tools.close()
    await rm(base, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 })
  })
  const file = (path: string) => join(root, path)
  const write = (path: string, content: string) => tools.run('write_file', { path, content })
  const read = (path: string) => tools.run('read_file', { path })
  const list = (path: string) => tools.run('list_files', { path })
  const run = (command: string) => tools.run('run_command', { command })
  return { base, file, read, write, list, run, controls, asks, events, tools }
}

test('完全访问在项目下创建、查看和替换 UTF-8 文件', async (t) => {
  const { file, write, read, list, asks } = setup(t, true)
  mkdirSync(file('文档'))
  await write('文档/说明.txt', '中文内容\n')
  assert.equal(await read('文档/说明.txt'), '中文内容\n')
  assert.equal(await list('.'), '文档/')
  assert.equal(await list('文档'), '说明.txt')
  await write('文档/说明.txt', '')
  assert.equal(readFileSync(file('文档/说明.txt'), 'utf8'), '')
  assert.equal(asks.length, 0)
})

test('拒绝隐藏路径、敏感文件、越界、链接、二进制和超限文件', async (t) => {
  const { base, file, read, write, list } = setup(t, true)
  writeFileSync(file('.env'), 'hidden')
  writeFileSync(file('credentials.json'), 'hidden')
  writeFileSync(file('binary'), Buffer.from([0xff]))
  writeFileSync(file('large'), Buffer.alloc(1024 * 1024 + 1, 65))
  const external = join(base, 'other.txt')
  writeFileSync(external, 'other')
  linkSync(external, file('hard'))
  symlinkSync(base, file('jump'), win ? 'junction' : 'dir')
  for (const path of [
    '../other.txt',
    external,
    '.env',
    'a/../b',
    'a\\..\\b',
    'credentials.json',
    'jump/other.txt',
    'hard',
    'binary',
    'large'
  ]) {
    await assert.rejects(read(path))
    await assert.rejects(write(path, 'edited'))
  }
  assert.equal(await list('.'), 'binary\nlarge')
  await assert.rejects(list('jump'))
  await assert.rejects(write('new', 'a'.repeat(1024 * 1024 + 1)))
  await assert.rejects(write('new', '\x00'))
  assert.equal(readFileSync(external, 'utf8'), 'other')
})

test('逐次写入预览原文与新文，一次审批失效后不能覆盖外部修改', async (t) => {
  const { file, write, asks, controls } = setup(t)
  const first = write('note', '原文')
  assert.equal(asks[0].ask.kind, 'edit')
  assert.equal(existsSync(file('note')), false)
  asks[0].answer(true)
  await first
  const second = write('note', '新文')
  assert.notEqual(asks[1].ask.id, asks[0].ask.id)
  assert.match(asks[1].ask.command, /原文[\s\S]+新文/)
  writeFileSync(file('note'), '本人修改')
  asks[1].answer(true)
  await assert.rejects(second, /变化/)
  controls.decision = false
  await assert.rejects(write('note', '新文'), /拒绝/)
  assert.equal(readFileSync(file('note'), 'utf8'), '本人修改')
  controls.decision = true
  await write('note', '已确认')
  assert.equal(readFileSync(file('note'), 'utf8'), '已确认')
  await assert.rejects(write('note', 'x'.repeat(3001)), /预览/)
})

test('取消、关闭、工作区切换和错误参数都不能继续执行', async (t) => {
  const { tools, write, read, asks, controls, file } = setup(t)
  await assert.rejects(tools.run('unknown', {}))
  await assert.rejects(tools.run('run_command', { command: 'echo x', fullAccess: true }))
  const pending = write('note', '等待审批')
  await assert.rejects(read('note'), /正在进行/)
  tools.cancel()
  await assert.rejects(pending, /取消/)
  asks[0].answer(true)
  const changed = write('note', '过期')
  controls.active = false
  asks[1].answer(true)
  await assert.rejects(changed, /失效/)
  await assert.rejects(read('note'), /失效/)
  controls.active = true
  tools.close()
  await assert.rejects(write('note', '已关闭'), /关闭/)
  assert.equal(existsSync(file('note')), false)
})

test('真实执行器按次审批，拒绝后不执行，批准后只读沙箱运行命令', needsCLI, async (t) => {
  const { controls, asks, run, events, file } = setup(t)
  controls.decision = false
  await assert.rejects(run(win ? 'Write-Output denied' : 'echo denied'), /拒绝/)
  assert.equal(events.at(-1)?.status, 'declined')
  controls.decision = true
  const result = await run(win ? "Write-Output '中文输出'" : "printf '中文输出'")
  assert.match(result, /退出码 0[\s\S]+中文输出/)
  assert.equal(asks.length, 2)
  assert.equal(events.at(-1)?.status, 'completed')
  assert.equal(events.at(-1)?.id, events.at(-2)?.id)
  await run(win ? 'Set-Content -Path denied.txt -Value test' : 'echo test > denied.txt')
  assert.equal(existsSync(file('denied.txt')), false)
})

test('真实完全访问命令在工作区执行，回传 UTF-8、错误码和命令卡片', needsCLI, async (t) => {
  const { run, events, asks, file } = setup(t, true)
  const result = await run(
    win
      ? "Set-Content -Path result.txt -Value ok; Write-Output '输出验证'; exit 7"
      : 'echo ok > result.txt; echo 输出验证; exit 7'
  )
  assert.match(result, /退出码 7[\s\S]+输出验证/)
  assert.equal(readFileSync(file('result.txt'), 'utf8').trim(), 'ok')
  assert.deepEqual(
    events.map((e) => e.status),
    ['inProgress', 'failed']
  )
  assert.equal(events[1].exitCode, 7)
  assert.equal(asks.length, 0)
})

test('取消后迟到的命令审批不触发执行', needsCLI, async (t) => {
  const { run, tools, asks, events } = setup(t)
  const pending = assert.rejects(run('echo late'), /取消/)
  for (let i = 0; i < 200 && !asks.length; i++) await delay(50)
  assert.ok(asks.length)
  tools.cancel()
  asks[0].answer(true)
  await pending
  assert.deepEqual(
    events.map((e) => e.status),
    ['inProgress', 'failed']
  )
})

for (const action of ['取消', '撤销授权']) {
  test(action + '后正在运行的命令不再产生后续写入', needsCLI, async (t) => {
    const { run, tools, file, controls } = setup(t, true)
    const ongoing = assert.rejects(
      run(
        win
          ? 'Set-Content start.txt ok; Start-Sleep -Seconds 2; Set-Content late.txt error'
          : 'echo ok > start.txt; sleep 2; echo error > late.txt'
      ),
      /取消/
    )
    for (let i = 0; i < 200 && !existsSync(file('start.txt')); i++) await delay(50)
    assert.ok(existsSync(file('start.txt')))
    if (action === '取消') tools.cancel()
    else controls.active = false
    await ongoing
    await delay(2300)
    assert.equal(existsSync(file('late.txt')), false)
  })
}
