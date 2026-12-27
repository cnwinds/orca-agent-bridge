import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { join, resolve } from 'node:path'
import { CommandOutputs, outputPath } from '../src/core/command-output.ts'
import { runWorkOp, type WorkOpRuntime } from '../src/core/work-ops.ts'
import { dshOperation } from '../src/agents/hooked/dsh-tools.ts'
import { WorkFiles } from '../src/agents/hooked/channel.ts'

function fixture(t: TestContext) {
  const store = new CommandOutputs()
  t.after(() => store.close())
  function capture(data: Buffer, step = data.length || 1) {
    const stream = store.capture()
    for (let i = 0; i < data.length; i += step) stream.append(data.subarray(i, i + step))
    return stream.finish()
  }
  return { store, capture }
}

function firstPath(summary: string) {
  const path = /\.bridge-output\/[a-f0-9-]+\/0\.txt/.exec(summary)?.[0]
  assert.ok(path)
  return path
}

test('按字节判断 30000 边界，预览不截断 UTF-8 字符，分页可以还原完整长行和多行', (t) => {
  const { store, capture } = fixture(t)
  assert.equal(capture(Buffer.alloc(0)), '')
  const inline = '文'.repeat(10000)
  assert.equal(capture(Buffer.from(inline), 137), inline)
  for (const source of [
    inline + '!',
    'a'.repeat(2047) + '🌟'.repeat(90000) + 'end',
    '行\r\n'.repeat(13000) + '末行',
    'x'.repeat(16383) + '中文'.repeat(5000)
  ]) {
    const summary = capture(Buffer.from(source), 2011)
    const preview = summary.split('bytes]\n').at(-1)!
    assert.ok(source.startsWith(preview))
    assert.ok(Buffer.byteLength(preview) <= 2048 && Buffer.byteLength(preview) >= 2045)
    let path = firstPath(summary)
    let body = ''
    for (let i = 0; i < 100; i++) {
      const ref = outputPath(path)!
      assert.equal(ref.offset, Buffer.byteLength(body))
      const content = store.read(ref)!
      assert.ok(content && Buffer.byteLength(content) <= 16500)
      const next = /^\[Next page: (.+)\]\n/.exec(content)
      body += next ? content.slice(next[0].length) : content
      if (!next) break
      path = next[1]
    }
    assert.equal(body, source)
  }
})

test('虚拟引用只读且会话隔离，关闭或逐出后失效，不接受父目录或伪造偏移', (t) => {
  const { store, capture } = fixture(t)
  const path = firstPath(capture(Buffer.alloc(31000, 65)))
  const ref = outputPath(path)!
  const root = resolve('test')
  assert.deepEqual(outputPath(join(root, path), root), ref)
  assert.equal(outputPath(join(root, 'other', path), root), undefined)
  assert.equal(outputPath('foo/../' + path, root), undefined)
  assert.equal(outputPath(path.replace('/0.txt', '/-1.txt')), undefined)
  assert.equal(store.read({ ...ref, offset: 31000 }), undefined)
  assert.equal(fixture(t).store.read(ref), undefined)
  assert.ok(store.read(ref))
  let newest = ref
  for (let i = 0; i < 32; i++) newest = outputPath(firstPath(capture(Buffer.alloc(32123, 66))))!
  assert.equal(store.read(ref), undefined)
  assert.ok(store.read(newest))
  store.close()
  assert.equal(store.read(newest), undefined)
})

test('超过 16 MiB 仍终止收集，取消后不影响下一个命令', (t) => {
  const { store, capture } = fixture(t)
  const stream = store.capture()
  const chunk = Buffer.alloc(1024 * 1024, 65)
  try {
    for (let i = 0; i < 16; i++) assert.equal(stream.append(chunk), true)
    assert.equal(stream.append(Buffer.from('!')), false)
  } finally {
    stream.cancel()
  }
  assert.equal(capture(Buffer.from('ok')), 'ok')
})

test('DSH 通过原有 read_file 与结构化文件操作读取输出，旧引用不可改写或删除', async (t) => {
  const { store, capture } = fixture(t)
  const workspace = resolve('test')
  const summary = capture(Buffer.from('HEAD' + 'x'.repeat(31000) + 'TAIL'))
  const rt: WorkOpRuntime = {
    workspace,
    check() {},
    signal: new AbortController().signal,
    fullAccess: false,
    rg: null,
    request() {
      assert.fail()
    },
    readOutput: (ref) => store.read(ref),
    async shell() {
      return { output: summary, durationMs: 1, exitCode: 0 }
    }
  }
  const files = new WorkFiles({
    model: 'demo',
    workspace,
    windows: process.platform === 'win32',
    lost() {
      assert.fail()
    },
    tool: (op, args) => runWorkOp(op, args, rt)
  })
  const path = firstPath(summary)
  const first = await dshOperation(files, 'read_file', { file_path: path })
  assert.match(String(first.output), /HEAD/)
  const next = /Next page: (.+?)\]/.exec(String(first.output))?.[1]
  assert.ok(next)
  const second = await dshOperation(files, 'read_file', { file_path: join(workspace, next) })
  assert.match(String(second.output), /TAIL/)
  for (const op of ['fs.write', 'fs.delete']) {
    const r = await files.run(op, op === 'fs.write' ? { path, content: 'bad' } : { path })
    assert.ok(r.error)
  }
  store.close()
  assert.equal((await files.run('fs.read', { path })).error, 'file_not_found')
})
