import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkFiles } from '../src/agents/hooked/channel.ts'
import { dshOperation, dshNames } from '../src/agents/hooked/dsh-tools.ts'
import { WorkTools } from '../src/antigravity/work.ts'

function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-patch-')))
  const file = (name: string) => join(root, name)
  writeFileSync(file('a.txt'), 'a\nb\n')
  const asks: string[] = []
  const calls: string[] = []
  const tools = new WorkTools({
    workspace: root,
    binary: '',
    fullAccess: false,
    active: () => true,
    request(q, reply) {
      asks.push(q.kind ?? 'command')
      reply(true)
    },
    event() {}
  })
  t.after(async () => {
    tools.close()
    await rm(root, { recursive: true, force: true })
  })
  const files = new WorkFiles({
    model: 'demo',
    workspace: root,
    windows: true,
    lost() {
      assert.fail()
    },
    async tool(op, args) {
      calls.push(op)
      if (op === 'shell') {
        assert.deepEqual(args, { command: 'demo', cwd: '.', timeoutMs: 120000 })
        return JSON.stringify({ exitCode: 7, output: 'sample' })
      }
      return tools.run(op, args)
    }
  })
  const run = (name: string, args: Record<string, unknown>) => dshOperation(files, name, args)
  return { file, run, asks, calls }
}

test('DSH 九个工具在工作机执行，补丁逐文件审批并保留命令退出码', async (t) => {
  const { run, file, asks } = setup(t)
  assert.equal(dshNames.length, 9)
  assert.match(String((await run('list_dir', {})).output), /a\.txt/)
  assert.match(String((await run('glob_path', { pattern: '*.txt' })).output), /a\.txt/)
  assert.match(
    String((await run('grep_content', { pattern: 'b', output_mode: 'content' })).output),
    /a\.txt:2:b/
  )
  const a = { file_path: 'a.txt' }
  assert.match(String((await run('read_file', { ...a, offset: 2, limit: 1 })).output), /2→b/)
  assert.ok((await run('edit_file', { ...a, old_string: 'a', new_string: '$&' })).output)
  assert.equal(readFileSync(file('a.txt'), 'utf8'), '$&\nb\n')
  assert.ok((await run('write_file', { file_path: 'b.txt', content: 'old' })).output)
  const input =
    '*** Begin Patch\n*** Update File: a.txt\n@@\n-b\n+c\n*** Add File: c.txt\n+new\n*** Delete File: b.txt\n*** End Patch'
  assert.ok((await run('apply_patch', { input })).output)
  assert.equal(readFileSync(file('a.txt'), 'utf8'), '$&\nc\n')
  assert.equal(readFileSync(file('c.txt'), 'utf8'), 'new\n')
  assert.ok(!existsSync(file('b.txt')))
  assert.ok((await run('delete_file', a)).output)
  assert.ok(!existsSync(file('a.txt')))
  assert.deepEqual(asks, Array(6).fill('edit'))
  assert.match(String((await run('run_command', { command: 'demo' })).output), /Exit code 7\nsample/)
})

test('DSH 拒绝路径别名重复的补丁、未知参数、后台命令和失效摘要', async (t) => {
  const { run, file, asks, calls } = setup(t)
  const input = '*** Begin Patch\n*** Delete File: a.txt\n*** Add File: ./A.txt\n+new\n*** End Patch'
  assert.equal((await run('apply_patch', { input })).error, 'rejected')
  assert.equal(
    (await run('run_command', { command: 'demo', run_in_background: true })).error,
    'rejected'
  )
  assert.equal((await run('write_file', { path: 'a.txt', content: 'x', extra: true })).error, 'rejected')
  assert.equal((await run('browser', {})).error, 'rejected')
  assert.deepEqual(calls, [])
  await run('read_file', { file_path: 'a.txt' })
  writeFileSync(file('a.txt'), 'changed')
  assert.equal((await run('write_file', { file_path: 'a.txt', content: 'y' })).error, 'conflict')
  assert.deepEqual(asks, [])
  assert.equal(readFileSync(file('a.txt'), 'utf8'), 'changed')
})
