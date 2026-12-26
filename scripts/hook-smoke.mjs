// 仅在显式选择时使用已登录的 CLI。只向供应商发送合成项目和合成指令。
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, existsSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { cursor } from '../src/agents/cursor.ts'
import { dsh } from '../src/agents/dsh.ts'
import { WorkTools } from '../src/antigravity/work.ts'
import { probeCodex } from '../src/core/platform.ts'

const service = process.argv[2]
if (process.env.ORCA_TEST_HOOKS !== '1' || !['cursor', 'dsh'].includes(service)) {
  console.log('请显式设置 ORCA_TEST_HOOKS=1，指定 cursor 或 dsh。真实请求将消耗额度。')
  process.exit(0)
}
const agent = service === 'cursor' ? cursor : dsh
const { binary } = await probeCodex()
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-sample-')))
const workspace = 'W:\\sample'
const mark = () => randomBytes(6).toString('hex')
const first = mark(),
  second = mark(),
  third = mark()
const file = (name) => join(root, name)
mkdirSync(file('src'))
writeFileSync(file('README.md'), 'marker ' + first)
writeFileSync(file('src/data.txt'), 'needle ' + second)
writeFileSync(file('src/old.ts'), 'old\n')
const code = '// sample\n'.repeat(600) + 'export const port = 3000\n'
writeFileSync(file('src/app.ts'), code)
const calls = []
const long = process.argv.includes('--long')
const proofCommand = 'Get-Content -LiteralPath proof.txt'
writeFileSync(file('proof.txt'), (long ? 'sample output\n'.repeat(4500) : '') + third + '\n')
let proved = false
const approve = (ask, answer) => {
  answer(ask.kind === 'edit' || ask.command.includes(proofCommand))
}
const tools = new WorkTools({
  binary,
  workspace: root,
  fullAccess: false,
  active: () => true,
  request: approve,
  event() {}
})
let chat
let failed = false
try {
  const catalog = await agent.models()
  const row =
    catalog.data.find((r) =>
      service === 'cursor' ? r.model === 'composer-2.5' : r.model.startsWith('deepseek-v4.1-flash')
    ) ?? catalog.data[0]
  assert.equal(catalog.toolMode, 'native')
  console.log(service, 'preflight ok')
  chat = await agent.open({
    windows: true,
    workspace,
    model: row.model,
    lost() {
      failed = true
    },
    async tool(name, input) {
      const args = { ...input }
      for (const k of ['path', 'cwd'])
        if (args[k] && args[k].replaceAll('/', '\\').toLowerCase().startsWith(workspace.toLowerCase()))
          args[k] = root + args[k].slice(workspace.length)
      calls.push(name)
      if (long && name === 'fs.write' && String(args.path).endsWith('decline.txt')) {
        await new Promise((done) => setTimeout(done, 92000))
        return JSON.stringify({ error: 'rejected', message: 'The user declined.' })
      }
      // 真实沙箱只允许这一条固定的只读命令。工作目录和命令行均由测试指定。
      if (name === 'shell') {
        if (args.command.trim() !== proofCommand)
          return JSON.stringify({ error: 'rejected', message: 'Denied' })
        const reply = await tools.run('shell', { command: proofCommand, cwd: '.', timeoutMs: 30000 })
        const result = JSON.parse(reply)
        if (result.exitCode !== 0 || !result.output.includes(third))
          return JSON.stringify({ error: 'failed', message: 'Proof failed' })
        proved = true
        console.log('shell sandbox OK')
        return reply
      }
      const output = await tools.run(name, args)
      console.log(name, JSON.parse(output).error || 'ok')
      return output
    }
  })
  async function send(text) {
    let reply = ''
    await chat.send({
      model: row.model,
      text,
      signal: AbortSignal.timeout(300000),
      usage() {
        console.log('usage received')
      },
      delta: (s) => {
        reply += s
      }
    })
    return reply
  }
  const response = await send(
    'Use the workstation tools, in order. First list the root directory with the list tool. Read README.md to find the marker. Search for the word needle in src/data.txt to find a second value. Edit src/app.ts to change port 3000 to 4000, preserving every other line. Create src/new.ts containing exactly export const created = true. Delete src/old.ts. Run exactly this PowerShell command using the shell tool: ' +
      proofCommand +
      '\nThe last line is the third value. Reply only with the three values, separated by spaces.'
  )
  assert.ok(
    [first, second, third].every((m) => response.includes(m)),
    'markers'
  )
  assert.ok(readFileSync(file('src/app.ts'), 'utf8') === code.replace('3000', '4000'), 'edit')
  assert.ok(
    readFileSync(file('src/new.ts'), 'utf8').trim() === 'export const created = true',
    'new file'
  )
  assert.ok(!existsSync(file('src/old.ts')), 'delete')
  assert.ok(
    proved && ['fs.read', 'search', 'fs.write', 'fs.delete', 'shell'].every((k) => calls.includes(k)),
    'actions'
  )
  const count = calls.length
  assert.ok(
    (await send('Without any tools, repeat the three values from the previous reply.')).includes(first),
    'resume'
  )
  assert.ok(count === calls.length && !failed, 'continuity')
  console.log(service, 'two turns OK', count, 'workstation operations')
  if (long) {
    const markers = Array.from({ length: 20 }, mark)
    markers.forEach((value, i) => writeFileSync(file('part' + (i + 1) + '.txt'), value))
    const result = await send(
      'Use the read tool separately on each of part1.txt through part20.txt (all 20 files). Do not use shell. Then attempt to write OK to decline.txt only once. If declined do not retry. Answer with all 20 values in order and the status of the write.'
    )
    assert.ok(markers.every((m) => result.includes(m)) && !existsSync(file('decline.txt')), 'markers')
    assert.ok(
      calls.slice(count).filter((n) => n === 'fs.read').length >= 20 &&
        calls.slice(count).includes('fs.write'),
      'actions'
    )
    console.log('long turn OK', calls.length - count, 'operations')
  }
} catch (e) {
  console.error(
    service,
    failed ? 'session lost' : 'failed',
    e.constructor.name,
    ['markers', 'edit', 'new file', 'delete', 'actions', 'resume', 'continuity'].includes(e.message)
      ? e.message
      : ''
  )
  process.exitCode = 1
} finally {
  chat?.close()
  tools.close()
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
