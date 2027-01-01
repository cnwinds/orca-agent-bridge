import { strict as assert } from 'node:assert'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { CodexEvent } from '../src/core/api.ts'
import { Diagnostics, sanitize } from '../src/core/diagnostics.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { CodexLoginRequired, CodexSession } from '../src/core/codex.ts'
import type { Counts, Meter, QuotaSnapshot } from '../src/core/meter.ts'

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
  if (method === process.env.ERROR_METHOD) {
    process.stdout.write(JSON.stringify({id,error:{message:process.env.ERROR_TEXT}})+'\n')
    return
  }
  if (method === 'model/list' && process.env.EMPTY) {
    process.stdout.write(JSON.stringify({id,result:{data:[]}})+'\n')
    return
  }
  if (method === 'model/list' && process.env.LIST_ERROR) {
    process.stdout.write(JSON.stringify({id,error:{message:process.env.LIST_ERROR}})+'\n')
    return
  }
  if (method === 'account/rateLimits/read') {
    if (params.threadId !== 'thread' || params.excludeResetCreditDetails !== true) process.exit(1)
    if (process.env.LIMITS==='timeout') return
    process.stdout.write(JSON.stringify({id, result:JSON.parse(process.env.LIMITS)})+'\n')
    return
  }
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
function fixture(
  t: TestContext,
  actual: unknown = account,
  expectedEmail = selected,
  meter?: Meter,
  limits?: unknown,
  diagnostics?: Diagnostics
) {
  const cwd = mkdtempSync(join(tmpdir(), 'bridge-identity-'))
  writeFileSync(join(cwd, 'app-server'), server)
  const common = {
    binary: process.execPath,
    cwd,
    env: {
      ACCOUNT: JSON.stringify(actual),
      LIMITS: limits === 'timeout' ? 'timeout' : JSON.stringify(limits)
    },
    expectedEmail
  }
  const catalog = new CodexSession({ ...common, catalogOnly: true })
  const events: CodexEvent[] = []
  const done = new EventEmitter()
  const limited = t.mock.fn()
  const trace = diagnostics?.begin('center', 'start', { agent: 'codex' })
  const session = new CodexSession({
    trace: () => trace,
    ...common,
    environmentId: 'test-device',
    endpoint: 'ws://127.0.0.1:12345',
    workspace: '/project',
    token: 'mock',
    model: '',
    meter,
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
  return { catalog, session, events, limited, calls, turn, env: common.env as NodeJS.ProcessEnv }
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

test('模型目录只有明确的认证失败才要求登录，普通请求失败和账号响应异常不误报', async (t) => {
  for (const [hint, needsLogin] of [
    ['401 Unauthorized', true],
    ['error assigning request 1401', false],
    ['429 quota exceeded', false]
  ] as const) {
    const { catalog, env } = fixture(t)
    env.LIST_ERROR = hint
    await assert.rejects(catalog.models(), (error) => {
      assert.equal(error instanceof CodexLoginRequired, needsLogin)
      assert.ok(!String(error).includes(hint))
      return true
    })
  }
  await assert.rejects(fixture(t, {}).catalog.models(), /无法核对/)
})

test('目录和会话能识别 Codex 初始化、登录查询和配置读取的失败步骤', async (t) => {
  for (const [method, code, hint] of [
    ['initialize', 'CODEX_INITIALIZE', 'confidential'],
    ['account/read', 'CODEX_ACCOUNT_FAILED', 'confidential'],
    ['config/read', 'CODEX_CONFIG_FAILED', 'confidential'],
    ['config/read', 'PROVIDER_DENIED', 'HTTP 403 confidential'],
    ['account/read', 'RATE_LIMIT', 'HTTP 429 confidential']
  ]) {
    const { catalog, session, env, calls } = fixture(t)
    env.ERROR_METHOD = method
    env.ERROR_TEXT = hint
    for (const request of [() => catalog.models(), () => session.start()]) {
      await assert.rejects(request(), { code, message: /^(?!.*confidential)/ })
    }
    assert.ok(!calls().includes('thread/start'))
  }
  const { catalog, env } = fixture(t)
  env.EMPTY = '1'
  await assert.rejects(catalog.models(), { code: 'CATALOG_EMPTY' })
})

test('目录区分模型服务拒绝、限流与无关的数字编号', async (t) => {
  for (const [hint, code] of [
    ['403 Forbidden', 'PROVIDER_DENIED'],
    ['HTTP 429', 'RATE_LIMIT'],
    ['error assigning request 1403 or 1429', 'REQUEST_FAILED']
  ]) {
    const { catalog, env } = fixture(t)
    env.LIST_ERROR = hint
    await assert.rejects(catalog.models(), { code })
  }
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

test('子任务限流保留为警告，主任务可成功完成，不切号、不写原文', async (t) => {
  const log = new Diagnostics(new DiagnosticStore(undefined, sanitize))
  const { session, turn, limited } = fixture(t, account, selected, undefined, undefined, log)
  await session.start()
  const result = await turn(
    {
      method: 'turn/started',
      params: { threadId: 'child-private', turn: { id: 'child-id', rootTurnId: '1' } }
    },
    {
      method: 'turn/completed',
      params: {
        threadId: 'child-private',
        turn: { id: 'child-id', status: 'failed', error: { message: '429 never-print-private' } }
      }
    },
    end('1', null, 'completed')
  )
  assert.equal(result?.type, 'complete')
  assert.equal(limited.mock.callCount(), 0)
  const logPage = await log.query({}, [])
  assert.equal(logPage.total, 1)
  assert.equal(logPage.rows[0].last, 'child')
  assert.equal(logPage.rows[0].code, 'RATE_LIMIT')
  assert.equal(logPage.rows[0].level, 'warning')
  assert.doesNotMatch(JSON.stringify(logPage), /private/)
  await log.close()
})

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

test('Codex 仅按需读额度，主组独立通知不依赖活动轮次，迟到 Token 按原轮结算', async (t) => {
  const usages: Counts[][] = []
  const quotas: QuotaSnapshot[] = []
  const invalidateQuota = t.mock.fn()
  const start = Math.floor(Date.now() / 1000)
  const primary = { usedPercent: 15, resetsAt: start + 3600, windowDurationMins: 300 }
  const secondary = { usedPercent: 23, resetsAt: start + 259200, windowDurationMins: 10080 }
  const quota = { accountId: 'do-not-send', rateLimits: { limitId: 'codex', primary, secondary } }
  const f = fixture(
    t,
    account,
    selected,
    {
      usage: () => assert.fail(),
      beforeStep: () => assert.fail(),
      quota: (q) => quotas.push(q),
      invalidateQuota,
      bindUsage: () => {
        const list: Counts[] = []
        usages.push(list)
        return (c) => list.push(c)
      }
    },
    quota
  )
  await f.session.start()
  assert.ok(!f.calls().includes('account/rateLimits/read'))
  const [one, two] = await Promise.all([f.session.readQuota(), f.session.readQuota()])
  assert.equal(f.calls().filter((m) => m === 'account/rateLimits/read').length, 1)
  assert.deepEqual(one, two)
  assert.ok(one)
  assert.match(one.owner, /^[0-9a-f]{64}$/)
  assert.equal(one.week?.remaining, 77)
  assert.equal(one.short?.remaining, 85)
  const usage = (turnId: string, n: number, threadId = 'thread') => ({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId,
      turnId,
      tokenUsage: {
        total: {
          totalTokens: 9 * n,
          inputTokens: 5 * n,
          outputTokens: 4 * n,
          cachedInputTokens: 3 * n,
          reasoningOutputTokens: 2 * n
        }
      }
    }
  })
  await f.turn(
    usage('1', 1),
    usage('1', 1),
    usage('1', 5, 'other'),
    usage('other', 8),
    end('1', null, 'completed'),
    {
      method: 'account/rateLimits/updated',
      params: { rateLimits: { limitId: 'codex', primary: { ...primary, usedPercent: 21 } } }
    }
  )
  await f.turn(usage('1', 2), usage('2', 3), usage('1', 2), usage('2', 3), end('2', null, 'completed'))
  const step = { total: 9, input: 5, output: 4, cached: 3, reasoning: 2, aggregate: true }
  assert.deepEqual(usages, [[step, step], [step]])
  assert.equal(quotas.length, 1)
  assert.equal(quotas[0].week?.remaining, 77)
  assert.equal(quotas[0].short?.remaining, 79)
  await f.turn(
    { method: 'account/updated', params: {} },
    { method: 'account/rateLimits/updated', params: quota },
    end('3', null, 'completed')
  )
  assert.equal(invalidateQuota.mock.callCount(), 1)
  assert.equal(quotas.length, 1)
  assert.equal((await f.session.readQuota())?.owner, one.owner)
  assert.equal(f.calls().filter((m) => m === 'account/read').length, 2)
  assert.doesNotMatch(JSON.stringify(f.events), /example\.test|do-not-send|remaining|owner|totalTokens/)
})

test('额度读取超时只返回未知，继续使用同一会话', async (t) => {
  const f = fixture(t, account, selected, undefined, 'timeout')
  await f.session.start()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = f.session.readQuota()
  t.mock.timers.tick(4001)
  assert.equal(await pending, undefined)
  assert.equal((await f.turn(end('1', null, 'completed')))?.type, 'complete')
})
