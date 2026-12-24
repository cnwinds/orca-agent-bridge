import { strict as assert } from 'node:assert'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { CodexEvent } from '../src/core/api.ts'
import { CodexSession } from '../src/core/codex.ts'

// 只启动临时的 Node 脚本，不读取真实登录。模拟进程将测试指定的通知和应答合并写回。
const server = String.raw`
const { createInterface } = require('node:readline')
const { appendFileSync } = require('node:fs')
const results = {
  initialize: {},
  'account/read': { account: JSON.parse(process.env.ACCOUNT) },
  'config/read': { config: {} },
  'model/list': { data: [{ model: 'test-model' }] },
  'environment/add': {},
  'thread/start': {
    thread: { id: 'thread' }, modelProvider: 'openai', runtimeWorkspaceRoots: ['/project'],
    sandbox: { type: 'readOnly', networkAccess: false }, approvalsReviewer: 'user',
    approvalPolicy: 'on-request'
  }
}
let n = 0
createInterface({ input: process.stdin }).on('line', line => {
  const { method, id, params } = JSON.parse(line)
  if (id === undefined) return
  appendFileSync('calls', method + '\n')
  if (method !== 'turn/start') {
    process.stdout.write(JSON.stringify({ id, result: results[method] }) + '\n')
    return
  }
  const turnId = String(++n)
  const frames = [{ id, result: { turn: { id: turnId } } }, ...JSON.parse(params.input[0].text)]
  process.stdout.write(frames.map(f => JSON.stringify(f)).join('\n') + '\n')
})
`

const selected = 'Selected@Example.test'
const account = { type: 'chatgpt', email: selected.toLowerCase() }
function fixture(t: TestContext, actual: unknown = account, expectedEmail = selected) {
  const cwd = mkdtempSync(join(tmpdir(), 'bridge-identity-'))
  writeFileSync(join(cwd, 'app-server'), server)
  const common = {
    binary: process.execPath,
    cwd,
    env: { ACCOUNT: JSON.stringify(actual) },
    expectedEmail
  }
  const catalog = new CodexSession({ ...common, catalogOnly: true })
  const events: CodexEvent[] = []
  const done = new EventEmitter()
  const limited = t.mock.fn()
  const session = new CodexSession({
    ...common,
    environmentId: 'test-device',
    endpoint: 'ws://127.0.0.1:12345',
    workspace: '/project',
    token: 'mock',
    model: '',
    onLimited: limited,
    emit: (event) => {
      events.push(event)
      if (event.type === 'failure' || event.type === 'complete') done.emit('end')
    }
  })
  t.after(async () => {
    catalog.close()
    session.close()
    await rm(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 })
  })
  const calls = () => readFileSync(join(cwd, 'calls'), 'utf8').trim().split('\n')
  async function turn(...frames: unknown[]) {
    const end = once(done, 'end', { signal: AbortSignal.timeout(5_000) })
    await session.send(JSON.stringify(frames))
    await end
    return events.at(-1)
  }
  return { catalog, session, events, limited, calls, turn }
}

test('指定账号的目录和会话都先核对登录邮箱，忽略大小写', async (t) => {
  const { catalog, session, calls, events } = fixture(t)
  assert.equal((await catalog.models()).model, 'test-model')
  await session.start()
  assert.equal(events[0]?.type, 'ready')
  const login = ['initialize', 'account/read', 'config/read']
  assert.deepEqual(calls(), [...login, 'model/list', ...login, 'environment/add', 'thread/start'])
  assert.doesNotMatch(JSON.stringify(events), /example\.test/i)
})

test('登录不符、无法核对或空白选择都在绑定执行器和取目录前终止，错误不含邮箱', async (t) => {
  for (const [actual, expected] of [
    [{ ...account, email: 'someone@example.test' }, selected],
    [{ ...account, email: null }, selected],
    [{ type: 'chatgpt' }, ''],
    [{ ...account, type: 'apiKey' }, selected]
  ] as const) {
    const { catalog, session, events, calls } = fixture(t, actual, expected)
    for (const request of [() => catalog.models(), () => session.start()]) {
      await assert.rejects(request(), (error) => {
        assert.match(String(error), /请.*登录/)
        assert.doesNotMatch(String(error), /example\.test/i)
        return true
      })
    }
    assert.deepEqual(events, [])
    assert.deepEqual(calls(), ['initialize', 'account/read', 'initialize', 'account/read'])
  }
})

const usage = { codexErrorInfo: 'usageLimitExceeded', message: 'hidden@example.test' }
function failure(turnId: string, extra = {}) {
  return {
    method: 'error',
    params: { threadId: 'thread', turnId, willRetry: false, error: usage, ...extra }
  }
}
function end(id: string, error: unknown, status = 'failed') {
  return { method: 'turn/completed', params: { threadId: 'thread', turn: { id, status, error } } }
}

test('用量耗尽只上报一次，不重发请求，兼容只收到一种错误通知的情形', async (t) => {
  const { session, turn, events, limited, calls } = fixture(t)
  await session.start()
  assert.equal((await turn(failure('1'), end('1', usage)))?.type, 'failure')
  assert.equal(limited.mock.callCount(), 1)
  await turn(end('2', usage))
  assert.equal(limited.mock.callCount(), 2)
  await turn(failure('3'), end('3', null))
  assert.equal(limited.mock.callCount(), 3)
  assert.equal(calls().filter((m) => m === 'turn/start').length, 3)
  assert.doesNotMatch(JSON.stringify(events), /example\.test/i)
})

test('不将过期通知、可重试错误、用户文本、临时限流、网络故障或取消归为额度耗尽', async (t) => {
  const { session, turn, limited } = fixture(t)
  await session.start()
  await turn(
    failure('old'),
    failure('1', { threadId: 'other' }),
    failure('1', { willRetry: true }),
    {
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread', turnId: '1', delta: JSON.stringify(usage) }
    },
    end('1', null, 'completed')
  )
  await turn(end('2', { codexErrorInfo: 'rateLimitExceeded', message: '429 quota usage limit' }))
  await turn(end('3', { codexErrorInfo: 'serverOverloaded', message: 'usageLimitExceeded' }))
  await turn(end('4', { message: 'You’ve hit your usage limit.' }))
  await turn(end('5', usage, 'interrupted'))
  assert.equal(limited.mock.callCount(), 0)
})
