import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAttachments } from '../src/native/attachments.ts'
import { ChatFiles } from '../src/native/chat-files.ts'
import { ChatLog, transcript } from '../src/native/chat-log.ts'
import { lineReader } from '../src/core/lines.ts'
import { Threads } from '../src/core/threads.ts'

function folder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-log-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
const image = { mimeType: 'image/png', data: 'iVBORw0KGgo=' }
const model = 'bridge-codex/abc'
const rows = (path: string) =>
  readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))

test('记录按 Pi 的格式写入，首条消息前不产生文件，重新打开后内容一致', (t) => {
  const root = folder(t)
  const created: string[] = []
  const log = ChatLog.create('D:\\work\\项目', root, (path) => created.push(path))
  assert.ok(!existsSync(log.path))
  assert.match(log.path, /[\\/]sessions[\\/]--D--work-项目--[\\/][^\\/]+\.jsonl$/)
  assert.deepEqual(log.entries(), { entries: [], leafId: null })
  log.rename('标题')
  log.ask('看下这张图', [image], model, 'high')
  log.link('thread-1')
  log.step('先查一下。', { tool: 'bash', input: 'dir', output: 'a.txt' }, false)
  log.finish('完成', 'stop')
  assert.deepEqual(created, [log.path])
  const [header, ...entries] = rows(log.path)
  assert.deepEqual([header.type, header.version, header.id], ['session', 3, log.id])
  assert.deepEqual(
    entries.map((e) => e.message?.role ?? e.type),
    [
      'custom',
      'session_info',
      'model_change',
      'thinking_level_change',
      'user',
      'custom',
      'assistant',
      'toolResult',
      'assistant'
    ]
  )
  for (const [i, entry] of entries.entries()) assert.equal(entry.parentId, entries[i - 1]?.id ?? null)
  assert.equal(entries[6].message.content[1].id, entries[7].message.toolCallId)

  const again = ChatLog.open(log.path)
  assert.deepEqual([again.id, again.model, again.effort], [log.id, model, 'high'])
  assert.deepEqual(again.thread, { id: 'thread-1', seen: 1 })
  assert.deepEqual(again.exchanges, log.exchanges)
  assert.deepEqual(again.exchanges, [
    {
      user: '看下这张图',
      images: [image],
      steps: [{ tool: 'bash', input: 'dir', output: 'a.txt' }],
      assistant: '先查一下。完成',
      provider: 'bridge-codex'
    }
  ])
  // Orca 用上次读到的位置继续读取。
  const { entries: all, leafId } = again.entries()!
  assert.equal(all.length, entries.length)
  assert.equal(leafId, all.at(-1)!.id)
  again.ask('继续', [], model, 'high')
  again.finish('好', 'stop')
  assert.deepEqual(
    again.entries(leafId!)!.entries.map((e) => (e.message as { role: string }).role),
    ['user', 'assistant']
  )
  assert.equal(again.entries('unknown'), undefined)
})

test('没有任何结果就失败的消息不再带上，换过服务的问答不算在中心的会话里', (t) => {
  const log = ChatLog.create('/project', folder(t))
  log.ask('一', [], model)
  log.link('thread-1')
  log.finish('答一', 'stop')
  log.ask('二', [], model)
  log.finish('', 'error', '失败')
  log.ask('三', [], 'demo/other')
  log.finish('答三', 'stop')
  const again = ChatLog.open(log.path)
  assert.deepEqual(
    again.exchanges.map((e) => e.user),
    ['一', '三']
  )
  assert.equal(again.thread?.seen, 1)
  assert.equal(log.thread?.seen, 1)
})

test('不接受本机 Pi 的会话和损坏的文件，写到一半的最后一行可以修复', (t) => {
  const root = folder(t)
  const foreign = join(root, 'local.jsonl')
  const header = { type: 'session', version: 3, id: 'x', cwd: '/project' }
  writeFileSync(foreign, JSON.stringify(header) + '\n')
  assert.throws(() => ChatLog.open(foreign), /本机 Pi 的会话/)
  assert.throws(() => ChatLog.fork(foreign, '/other', root), /本机 Pi 的会话/)
  assert.throws(() => ChatLog.open(join(root, 'missing.jsonl')), /无法读取/)
  assert.throws(() => ChatLog.open('relative.jsonl'), /无法读取/)
  const log = ChatLog.create('/project', root)
  log.ask('一', [], model)
  log.finish('答一', 'stop')
  const before = readFileSync(log.path, 'utf8')
  appendFileSync(log.path, '{"type":"mess')
  const again = ChatLog.open(log.path)
  assert.equal(readFileSync(log.path, 'utf8'), before)
  again.ask('二', [], model)
  again.finish('答二', 'stop')
  assert.equal(ChatLog.open(log.path).exchanges.length, 2)
  writeFileSync(log.path, before.replace('"message"', '"mess'))
  assert.throws(() => ChatLog.open(log.path), /损坏/)
})

test('换目录继续时另存一份，不与原来的记录共用中心会话', (t) => {
  const root = folder(t)
  const log = ChatLog.create('/project', root)
  log.ask('一', [], model)
  log.link('thread-1')
  log.finish('答一', 'stop')
  const created: string[] = []
  const copy = ChatLog.fork(log.path, '/other', root, (path) => created.push(path))
  assert.notEqual(copy.path, log.path)
  assert.notEqual(copy.id, log.id)
  assert.deepEqual(created, [copy.path])
  assert.equal(copy.thread, undefined)
  assert.equal(rows(copy.path)[0].parentSession, log.path)
  assert.deepEqual(ChatLog.open(copy.path).exchanges, log.exchanges)
  assert.ok(!readFileSync(copy.path, 'utf8').includes('thread-1'))
})

test('清除只删除设备桥写的记录，打开的窗口从空白重新开始', (t) => {
  const root = folder(t)
  const files = new ChatFiles(join(root, 'native'))
  const save = (path: string) => void files.add(path)
  const log = ChatLog.create('/project', root, save)
  log.ask('一', [], model)
  log.link('thread-1')
  log.finish('答一', 'stop')
  const local = join(root, 'sessions', 'local.jsonl')
  writeFileSync(local, '{"type":"session"}\n{"type":"message"}\n')
  files.add(local)
  assert.equal(new ChatFiles(join(root, 'native')).count(), 2)
  log.forget()
  assert.equal(files.clear(), 0)
  assert.ok(!existsSync(log.path) && existsSync(local))
  assert.equal(new ChatFiles(join(root, 'native')).count(), 0)
  assert.deepEqual(log.exchanges, [])
  assert.equal(log.thread, undefined)
  log.ask('二', [], model)
  log.finish('答二', 'stop')
  assert.equal(files.count(), 1)
  assert.deepEqual(
    ChatLog.open(log.path).exchanges.map((e) => e.user),
    ['二']
  )
})

test('无法写入磁盘时聊天继续，不建立残缺的记录', (t) => {
  const root = folder(t)
  writeFileSync(join(root, 'sessions'), '占用了目录名')
  const log = ChatLog.create('/project', root)
  log.ask('一', [], model)
  log.finish('答一', 'stop')
  assert.equal(log.failed, true)
  assert.equal(log.exchanges.length, 1)
  const removed = ChatLog.create('/project', join(root, 'other'))
  removed.ask('一', [], model)
  rmSync(removed.path)
  removed.finish('答一', 'stop')
  assert.equal(removed.failed, true)
  assert.ok(!existsSync(removed.path))
})

test('早先的对话从最近的开始放，放不下时先省略工具结果', () => {
  const exchange = (user: string, output = '') => ({
    user,
    images: [],
    steps: output ? [{ tool: 'bash', input: 'dir', output }] : [],
    assistant: '答' + user,
    provider: 'demo'
  })
  const size = (text: string) => Buffer.byteLength(text)
  const all = [exchange('一'), exchange('二', 'x'.repeat(1500)), exchange('三', '结果')]
  const full = transcript(all, 8000, { steps: true, size })
  assert.ok(['一', '二', '三', '结果', 'xxx'].every((text) => full.includes(text)))
  const brief = transcript(all, 600, { steps: true, size })
  assert.ok(brief.includes('答二') && !brief.includes('xxx'))
  assert.ok(size(brief) <= 600)
  const last = transcript(all, 210, { steps: true, size })
  assert.ok(last.includes('答三') && !last.includes('答二'))
  assert.equal(transcript(all, 50, { steps: true, size }), '')
  assert.ok(!transcript(all, 8000, { steps: false, size }).includes('结果'))
})

test('附件按类型处理，只读取 Orca 附件目录中的文件', (t) => {
  const root = folder(t)
  const dir = join(root, 'agent-session-attachments', '01234567-89ab-cdef-0123-456789abcdef')
  mkdirSync(dir, { recursive: true })
  const put = (name: string, data: Buffer | string) => {
    writeFileSync(join(dir, name), data)
    return '@"' + join(dir, name) + '"'
  }
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(8)])
  const text = put('说明.txt', '第一行\n第二行')
  const gbk = put('旧.txt', Buffer.from('d6d0cec4', 'hex'))
  const wide = put('utf16.txt', Buffer.from('\ufeff宽字符', 'utf16le'))
  const binary = put('data.bin', Buffer.from([1, 0, 2]))
  const picture = put('图.png', png)
  const outside = join(root, 'secret.txt')
  writeFileSync(outside, '不应读取')
  const message = ['看这些', text, gbk, wide, binary, picture, '@"' + outside + '"'].join(' ')
  const result = readAttachments(message, 100000)
  for (const part of ['第一行\n第二行', '中文', '宽字符', 'Binary file'])
    assert.ok(result.text.includes(part), part)
  assert.ok(!result.text.includes('不应读取'))
  assert.deepEqual(result.images, [{ mimeType: 'image/png', data: png.toString('base64') }])
  const blind = readAttachments(message, 100000, false)
  assert.deepEqual(blind.images, [])
  assert.match(blind.text, /cannot be shown/)
  const long = put('长.txt', 'y'.repeat(50000))
  const cut = readAttachments(long, 5000).text
  assert.ok(
    cut.length <= 5000 && cut.includes('Truncated') && cut.includes(JSON.stringify(join(dir, '长.txt')))
  )
  assert.match(readAttachments('@"' + join(dir, 'gone.txt') + '"', 5000).text, /could not be read/)
  assert.equal(readAttachments(text, 10).text, '')
})

test('线程归属按设备、项目和权限核对，损坏的文件视为没有记录', async (t) => {
  const file = join(folder(t), 'data', 'threads.json')
  const threads = new Threads(file)
  const row = { id: 'a', device: 'one', workspace: '/p', home: '', full: false, at: 1 }
  threads.put(row)
  threads.put({ ...row, id: 'b', device: 'two' })
  const again = new Threads(file)
  assert.deepEqual(again.find('a', row), row)
  for (const patch of [{ device: 'two' }, { workspace: '/q' }, { full: true }])
    assert.equal(again.find('a', { ...row, ...patch }), undefined)
  let exit!: () => void
  again.hold('a', new Promise((resolve) => (exit = resolve)))
  setTimeout(exit, 50)
  assert.equal(await again.claim('a'), true)
  again.remove(['a'])
  assert.equal(new Threads(file).ofDevice('one').length, 0)
  assert.equal(new Threads(file).ofDevice('two').length, 1)
  writeFileSync(file, '[{"id":"../x"},')
  assert.equal(new Threads(file).ofDevice('two').length, 0)
})

test('并发恢复时最后一刻复核占用、替换和跨重载保留的额度标记', async (t) => {
  const file = join(folder(t), 'threads.json')
  const threads = new Threads(file)
  const row = { id: 'a', device: 'one', workspace: '/p', home: '', full: false, at: 1 }
  threads.put(row)
  assert.deepEqual(await Promise.all([threads.claim('a'), threads.claim('a')]), [true, true])
  assert.ok(threads.canResume(row))
  let release!: () => void
  threads.hold(
    'a',
    new Promise<void>((resolve) => {
      release = resolve
    })
  )
  assert.equal(threads.canResume(row), false)
  release()
  await threads.claim('a')
  assert.ok(threads.canResume(row))
  const replaced = { ...row, at: 2 }
  threads.put(replaced)
  assert.equal(threads.canResume(row), false)
  assert.ok(threads.canResume(replaced))
  threads.put({ ...row, limitedAccount: 'account' })
  const next = new Threads(file)
  const limited = next.find(row.id, row)!
  assert.equal(limited.limitedAccount, 'account')
  assert.equal(next.canResume(limited), false)
  assert.equal(next.ofDevice(row.device).length, 1)
  // 旧版本写下的停用标记不再阻止恢复。
  writeFileSync(file, JSON.stringify([{ ...row, resumeBlocked: true }]))
  const old = new Threads(file)
  assert.ok(old.canResume(old.find(row.id, row)!))
})

test('分块到达的长行完整拼接，超长、损坏和处理失败的行只跳过自身', () => {
  const lines: string[] = []
  const skipped: string[] = []
  const skip = (code: string) => void skipped.push(code)
  const read = lineReader(20, (line) => lines.push(line), skip)
  for (const chunk of ['a', 'b\nc', '', 'd\n\ne\nf']) read(chunk)
  assert.deepEqual(lines, ['ab', 'cd', 'e'])
  for (const chunk of ['x'.repeat(20), 'x'.repeat(50), '\ng', '\n']) read(chunk)
  assert.deepEqual(lines, ['ab', 'cd', 'e', 'g'])
  assert.deepEqual(skipped.splice(0), ['STREAM_TOO_LARGE'])

  const values: unknown[] = []
  const parse = (line: string) => {
    const value = JSON.parse(line)
    if (value === 0) throw Error('无法处理')
    values.push(value)
  }
  lineReader(20, parse, skip)('1\n{"a\n0\n2\n')
  assert.deepEqual(values, [1, 2])
  assert.deepEqual(skipped, ['STREAM_INVALID_JSON', 'STREAM_INVALID_EVENT'])
})
