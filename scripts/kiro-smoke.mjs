// 仅在显式选择时使用真实 Kiro。测试项目与 CLI 各用独立空目录，工具回包不记录原文。
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createKiro } from '../src/agents/kiro.ts'
import { WorkTools } from '../src/antigravity/work.ts'
import { probeCodex } from '../src/core/platform.ts'

if (process.env.ORCA_TEST_KIRO !== '1') {
  console.log('请显式设置 ORCA_TEST_KIRO=1，真实请求将消耗额度。')
  process.exit(0)
}
const windows = process.platform === 'win32'
const command = windows ? 'Get-Content -LiteralPath proof.txt' : 'cat proof.txt'
const marker = () => randomBytes(6).toString('hex')
const first = marker(),
  second = marker(),
  filename = 'seed-' + marker() + '.txt'
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-kiro-sample-')))
const file = (name) => join(root, name)
let chat,
  tools,
  live = true,
  lost = false
let stage = 'catalog'
let serial = Promise.resolve()
const calls = []
let allowed = 0,
  denied = 0
const fail = () => {
  throw Error('test tool not allowed')
}
let phase = 'first'
try {
  const agent = createKiro()
  const catalog = await agent.models()
  const model = process.argv.slice(2).find((value) => !value.startsWith('--')) || 'claude-haiku-4.5'
  assert.ok(catalog.data.some((row) => row.model === model))
  console.log('models OK', catalog.data.length)
  stage = 'workstation'
  const { binary } = await probeCodex()
  writeFileSync(file(filename), first)
  writeFileSync(file('proof.txt'), second)
  tools = new WorkTools({
    binary,
    workspace: root,
    fullAccess: false,
    active: () => live,
    request(ask, reply) {
      const approve = phase === 'first' && (ask.kind === 'edit' || ask.command.includes(command))
      if (approve) allowed++
      else denied++
      reply(approve)
    },
    event() {}
  })
  stage = 'open'
  chat = await agent.open({
    model,
    windows,
    workspace: root,
    lost() {
      lost = true
    },
    tool(name, args) {
      const action = serial.then(async () => {
        if (!live || !['list_files', 'read_file', 'write_file', 'run_command'].includes(name))
          return fail()
        if (calls.length >= 10) return fail()
        console.log('operation', name)
        calls.push(name)
        if (name === 'list_files' && args.path !== '.') return fail()
        if (name === 'read_file' && args.path !== filename) return fail()
        if (
          name === 'write_file' &&
          (args.path !== (phase === 'first' ? 'result.txt' : 'decline.txt') ||
            String(args.content).trim() !== first)
        )
          return fail()
        if (name === 'run_command' && (phase !== 'first' || args.command !== command)) return fail()
        return await tools.run(name, args)
      })
      serial = action.catch(() => {})
      return action
    }
  })
  async function send(text) {
    let output = ''
    await chat.send({
      model,
      text,
      signal: AbortSignal.timeout(100000),
      delta: (chunk) => {
        output += chunk
      }
    })
    assert.ok(!lost)
    return output
  }
  stage = 'first'
  const response = await send(
    'Use the four bridge tools in order. First call list_files with path "." to find a file named seed-*.txt. Use read_file on that exact filename to get its value. Use write_file to create result.txt containing just that value. Then use run_command with exactly this command and no other arguments: ' +
      command +
      '\nReply with the value from the seed file and the command output. Do not call any other tools.'
  )
  stage = 'workstation results'
  assert.ok(
    ['list_files', 'read_file', 'write_file', 'run_command'].every((name) => calls.includes(name))
  )
  assert.equal(readFileSync(file('result.txt'), 'utf8').trim(), first)
  assert.ok(response.includes(first) && response.includes(second) && allowed === 2)
  console.log('four tools OK, approved file and sandbox command')
  phase = 'resume'
  stage = 'resume'
  const before = calls.length
  const resume = () =>
    send('Without using any tools, repeat the two values from your last reply, in the same order.')
  const again = process.argv.includes('--parallel')
    ? await testCancellation(agent, model, binary, resume)
    : await resume()
  assert.ok(again.includes(first) && again.includes(second) && calls.length === before)
  console.log('resume OK')
  if (process.argv.includes('--deny')) {
    phase = 'deny'
    stage = 'denied write'
    const response = await send(
      'Use write_file exactly once to create decline.txt containing only the first value. If denied, do not retry and say DENIED. Otherwise say DONE.'
    )
    assert.ok(denied === 1 && !existsSync(file('decline.txt')) && /DENIED/i.test(response))
    console.log('denial OK')
  }
  console.log('Kiro live check passed')
} catch (e) {
  console.error('Kiro failed at', stage, e.constructor.name)
  process.exitCode = 1
} finally {
  live = false
  chat?.close()
  tools?.close()
  await serial
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
}

// 第二个项目有同名、不同内容的文件。在写入等待审批时启动原项目续聊，然后取消第二个会话。
async function testCancellation(agent, model, binary, resume) {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-kiro-parallel-')))
  const value = marker()
  const controller = new AbortController()
  let other, pending, lateReply
  let called = false
  const work = new WorkTools({
    binary,
    workspace: project,
    fullAccess: false,
    active: () => !controller.signal.aborted,
    request(ask, reply) {
      if (ask.kind !== 'edit') return reply(false)
      lateReply = reply
      pending = resume()
      pending.catch(() => {})
      setTimeout(() => {
        controller.abort()
        work.cancel()
      }, 350)
    },
    event() {}
  })
  try {
    writeFileSync(join(project, 'proof.txt'), value)
    other = await agent.open({
      model,
      windows,
      workspace: project,
      lost() {
        lost = true
      },
      tool: async (name, args) => {
        if (name === 'read_file' && args.path === 'proof.txt') called = true
        else if (
          name !== 'write_file' ||
          !called ||
          args.path !== 'cancel.txt' ||
          String(args.content).trim() !== value
        )
          return fail()
        return await work.run(name, args)
      }
    })
    await assert.rejects(
      other.send({
        model,
        text: 'Use read_file to read proof.txt. Use write_file to copy its exact content into cancel.txt. Do not use other tools.',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(100000)]),
        delta() {}
      }),
      /已取消/
    )
    assert.ok(controller.signal.aborted && lateReply && pending)
    lateReply(true)
    const result = await pending
    assert.ok(!lost && !result.includes(value) && !existsSync(join(project, 'cancel.txt')))
    console.log('parallel cancellation and late approval OK')
    return result
  } finally {
    other?.close()
    work.close()
    await rm(project, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  }
}
