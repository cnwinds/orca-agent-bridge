import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { WORK_HELP, workCommand } from '../src/control/work.ts'
import { CommandError } from '../src/control/common.ts'
import { initialState } from '../src/protocol.ts'
import type { Action, ClientState, Session, State } from '../src/protocol.ts'

const CODE = 'six4two'
const INVITE = 'one-time-invitation-token'

function center(over: Partial<ClientState> = {}): ClientState {
  return { id: 'center-1', status: 'online', code: '', host: '主机名', saved: true, ...over }
}

function session(over: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    project: '演示项目',
    path: '/home/user/私有目录/演示项目',
    agent: 'pi',
    model: 'gpt-5.2',
    status: 'busy',
    fullAccess: false,
    approval: null,
    ...over
  }
}

function state(over: Partial<State> = {}): State {
  return { ...initialState(), ...over }
}

// 模拟主控提供的 Context：act 记录调用，reply 为错误文案或直接返回的状态。
function harness(s: State, reply?: State | string) {
  const calls: Action[] = []
  const ctx = {
    state: s,
    act: async (action: Action) => {
      calls.push(action)
      if (typeof reply === 'string') return { ...s, error: reply }
      return reply ?? s
    }
  }
  return { calls, ctx }
}

async function call(s: State, args: string[], input?: string, reply?: State | string) {
  const { calls, ctx } = harness(s, reply)
  const result = await workCommand(ctx, args, input)
  return { calls, result }
}

async function expectError(args: string[], input?: string, s?: State) {
  return assert.rejects(
    workCommand({ state: s ?? state(), act: async () => s ?? state() }, args, input),
    (e: unknown) =>
      e instanceof CommandError &&
      e.message.length > 0 &&
      e.message.length < 2000 &&
      !e.message.includes(INVITE) &&
      !e.message.includes(CODE)
  )
}

const summary = (over: Record<string, unknown> = {}) => ({
  turns: 3,
  tokens: 1_500_000,
  reported: 3,
  input: 1_000_000,
  uncached: 600_000,
  cached: 400_000,
  output: 500_000,
  priced: 1_500_000,
  nanoUsd: 1_500_000_000,
  blocked: 1,
  models: [],
  ...over
})

const ownUsage = (today: Record<string, unknown> = {}) => ({
  today: summary(today),
  yesterday: summary(),
  week: summary(),
  seven: summary(),
  month: summary()
})

test('WORK_HELP 列出全部子命令', () => {
  for (const word of [
    'pair',
    'centers',
    'code',
    'select',
    'alias',
    'disconnect',
    'reconnect',
    'forget',
    'usage',
    'sessions',
    'approval',
    'approve',
    'approve-session',
    'session-access',
    'reject',
    'cancel',
    'clear-history confirm',
    'keep-command',
    'project',
    'full-access'
  ])
    assert.ok(WORK_HELP.includes(word), word)
})

test('pair 经标准输入携带邀请，输出不含邀请内容', async () => {
  const { calls, result } = await call(state(), ['pair', '我的电脑'], ' ' + INVITE + '\n')
  assert.deepEqual(calls, [{ type: 'pair', invitation: INVITE, name: '我的电脑' }])
  assert.deepEqual(result, { name: '我的电脑', status: 'idle', saved: false })
  assert.ok(!JSON.stringify(result).includes(INVITE))
})

test('pair 校验设备名和邀请，中心拒绝时抛出命令错误', async () => {
  await expectError(['pair', ''], INVITE)
  await expectError(['pair', 'a'.repeat(41)], INVITE)
  await expectError(['pair', '--force'], INVITE)
  await expectError(['pair', '我的电脑'])
  await expectError(['pair', '我的电脑'], '   ')
  const s = state()
  await assert.rejects(
    workCommand(
      { state: s, act: async () => ({ ...s, error: '此中心已在列表中，请直接重连。' }) },
      ['pair', '我的电脑'],
      INVITE
    ),
    (e: unknown) => e instanceof CommandError && e.message.includes('已在列表中')
  )
})

test('centers 列出中心且不泄露核对码', async () => {
  const pending = center({ id: 'center-2', status: 'pending', code: CODE, alias: '备注' })
  const s = state({ centers: [center(), pending], client: center() })
  const { result } = await call(s, ['centers'])
  assert.deepEqual(result, {
    centers: [
      {
        id: 'center-1',
        name: '主机名',
        alias: null,
        original: null,
        status: 'online',
        current: true,
        saved: true
      },
      {
        id: 'center-2',
        name: '备注',
        alias: '备注',
        original: '主机名',
        status: 'pending',
        current: false,
        saved: true
      }
    ]
  })
  assert.ok(!JSON.stringify(result).includes(CODE))
})

test('code 只在核对命令中显示验证码', async () => {
  const s = state({ client: center({ code: CODE, status: 'pending' }) })
  const { result } = await call(s, ['code'])
  assert.deepEqual(result, {
    centerId: 'center-1',
    name: '主机名',
    code: CODE,
    status: 'pending'
  })
  const other = await call(
    state({ centers: [center(), center({ id: 'center-2', code: CODE })], client: center() }),
    ['code', 'center-2']
  )
  assert.equal((other.result as { code: string }).code, CODE)
  await expectError(['code'], undefined, state())
  await expectError(['code', 'no-such'])
})

test('select 使用精确编号切换当前中心', async () => {
  const s = state({ centers: [center(), center({ id: 'center-2' })], client: center() })
  const { calls, result } = await call(s, ['select', 'center-2'])
  assert.deepEqual(calls, [{ type: 'selectCenter', id: 'center-2' }])
  assert.deepEqual(result, { selected: 'center-2', name: '主机名', status: 'online' })
  await expectError(['select', 'center'])
  await expectError(['select'])
  await expectError(['select', 'center-2', 'extra'])
})

test('alias 设置和清除中心备注', async () => {
  const s = state({ centers: [center()], client: center() })
  const renamed = state({ centers: [center({ alias: '备注名' })], client: center({ alias: '备注名' }) })
  const set = await call(s, ['alias', 'center-1', ' 备注名 '], undefined, renamed)
  assert.deepEqual(set.calls, [{ type: 'renameCenter', id: 'center-1', alias: '备注名' }])
  assert.deepEqual(set.result, { id: 'center-1', alias: '备注名', name: '备注名' })
  const clear = await call(s, ['alias', 'center-1'])
  assert.deepEqual(clear.calls, [{ type: 'renameCenter', id: 'center-1', alias: '' }])
  const blank = await call(s, ['alias', 'center-1', '  '])
  assert.deepEqual(blank.calls, [{ type: 'renameCenter', id: 'center-1', alias: '' }])
  await expectError(['alias', 'center-1', 'a'.repeat(41)])
})

test('disconnect、reconnect 和 forget 发送对应动作', async () => {
  const s = state({ centers: [center()], client: center() })
  const off = await call(s, ['disconnect', 'center-1'])
  assert.deepEqual(off.calls, [{ type: 'disconnect', centerId: 'center-1' }])
  assert.deepEqual(off.result, { id: 'center-1', name: '主机名', status: 'online' })
  const again = await call(s, ['reconnect', 'center-1'])
  assert.deepEqual(again.calls, [{ type: 'reconnect', centerId: 'center-1' }])
  const gone = await call(s, ['forget', 'center-1'])
  assert.deepEqual(gone.calls, [{ type: 'forget', centerId: 'center-1' }])
  assert.deepEqual(gone.result, { removed: true, id: 'center-1', name: '主机名' })
  await expectError(['disconnect', 'no-such'])
})

test('usage 返回五个周期的结构化汇总', async () => {
  const s = state({ client: center({ usage: ownUsage({ reported: 2 }) }) })
  const { result } = await call(s, ['usage'])
  const periods = (result as { periods: Record<string, unknown>[] }).periods
  assert.equal(periods.length, 5)
  assert.deepEqual(periods[0], {
    period: 'today',
    label: '今日',
    turns: 3,
    tokens: 1_500_000,
    reported: 2,
    cached: 400_000,
    output: 500_000,
    blocked: 1,
    usd: '$1.50',
    models: []
  })
  const off = await call(state({ client: center({ usage: 'off' }) }), ['usage'])
  assert.equal((off.result as { status: string }).status, 'off')
  const failed = await call(state({ client: center({ usage: 'error' }) }), ['usage'])
  assert.equal((failed.result as { status: string }).status, 'error')
  const none = await call(state({ client: center() }), ['usage'])
  assert.equal((none.result as { status: string }).status, 'unavailable')
  const other = await call(
    state({ centers: [center(), center({ id: 'center-2', usage: 'off' })], client: center() }),
    ['usage', 'center-2']
  )
  assert.equal((other.result as { status: string }).status, 'off')
  await expectError(['usage', 'no-such'])
})

test('usage 列出各模型明细', async () => {
  const s = state({
    client: center({
      usage: ownUsage({
        models: [
          {
            agent: 'pi',
            model: 'gpt-5.2',
            effort: 'high',
            turns: 2,
            tokens: 900_000,
            reported: 2,
            input: 600_000,
            uncached: 300_000,
            cached: 300_000,
            output: 300_000,
            priced: 900_000,
            nanoUsd: 0
          }
        ]
      })
    })
  })
  const { result } = await call(s, ['usage'])
  const today = (result as { periods: { models: Record<string, unknown>[] }[] }).periods[0].models
  assert.deepEqual(today, [
    { agent: 'Pi', model: 'gpt-5.2', effort: 'high', turns: 2, tokens: 900_000, usd: '$0.00' }
  ])
})

test('sessions 不输出路径和审批内容', async () => {
  const ask = {
    kind: 'edit' as const,
    id: 'approval-1',
    command: '机密预览',
    cwd: '/私密',
    reason: '改文件'
  }
  const s = state({
    sessions: [
      session({ approval: ask, waitSeconds: 4 }),
      session({
        id: 'session-2',
        status: 'ready',
        agent: 'codex',
        center: '主机名',
        centerId: 'center-1'
      })
    ]
  })
  const { result } = await call(s, ['sessions'])
  const text = JSON.stringify(result)
  assert.ok(!text.includes('私有目录') && !text.includes('机密预览') && !text.includes('/私密'))
  assert.deepEqual(result, {
    sessions: [
      {
        id: 'session-1',
        agent: 'Pi',
        model: 'gpt-5.2',
        label: null,
        effort: null,
        status: 'busy',
        center: null,
        centerId: null,
        project: '演示项目',
        fullAccess: false,
        waitingApproval: true,
        waitSeconds: 4
      },
      {
        id: 'session-2',
        agent: 'Codex',
        model: 'gpt-5.2',
        label: null,
        effort: null,
        status: 'ready',
        center: '主机名',
        centerId: 'center-1',
        project: '演示项目',
        fullAccess: false,
        waitingApproval: false,
        waitSeconds: null
      }
    ]
  })
})

test('sessions 只展示压缩耗时，兼容旧中心明确给出的超时秒数', async () => {
  const extra = { elapsedSeconds: 12, timeoutSeconds: 1800, percent: 50, token: 'secret' }
  const s = state({
    sessions: [
      session({
        id: 'session-1',
        status: 'busy',
        compaction: extra as Session['compaction']
      }),
      session({ id: 'session-2', status: 'busy' }),
      session({ id: 'session-3', status: 'busy', compaction: { elapsedSeconds: 2100 } })
    ]
  })
  const { result } = await call(s, ['sessions'])
  const [compacting, plain, current] = (result as { sessions: Record<string, unknown>[] }).sessions
  assert.deepEqual(compacting.compaction, { elapsedSeconds: 12, timeoutSeconds: 1800 })
  assert.ok(!('compaction' in plain))
  assert.deepEqual(current.compaction, { elapsedSeconds: 2100 })
  assert.ok(!JSON.stringify(result).includes('secret'))
})

test('sessions 仅在有等待或重试状态时输出 responseWait，且只含公开字段', async () => {
  const s = state({
    sessions: [
      session({
        id: 'session-1',
        status: 'busy',
        responseWait: {
          phase: 'retrying',
          elapsedSeconds: 35,
          attempt: 2,
          maxAttempts: 5,
          token: 'secret'
        } as Session['responseWait']
      }),
      session({
        id: 'session-2',
        status: 'busy',
        responseWait: { phase: 'waiting', elapsedSeconds: 8 }
      }),
      session({ id: 'session-3', status: 'busy' })
    ]
  })
  const { result } = await call(s, ['sessions'])
  const [retrying, waiting, plain] = (result as { sessions: Record<string, unknown>[] }).sessions
  assert.deepEqual(retrying.responseWait, {
    phase: 'retrying',
    elapsedSeconds: 35,
    attempt: 2,
    maxAttempts: 5
  })
  assert.deepEqual(waiting.responseWait, { phase: 'waiting', elapsedSeconds: 8 })
  assert.ok(!('attempt' in (waiting.responseWait as Record<string, unknown>)))
  assert.ok(!('maxAttempts' in (waiting.responseWait as Record<string, unknown>)))
  assert.ok(!('responseWait' in plain))
  assert.ok(!JSON.stringify(result).includes('secret'))
})

test('approval 是唯一输出待批内容的命令，目录只显示项目名', async () => {
  const ask = {
    kind: 'edit' as const,
    id: 'approval-1',
    command: '旧文 → 新文',
    cwd: '/home/user/私有目录/演示项目/子目录',
    reason: '修改说明.txt'
  }
  const s = state({ sessions: [session({ approval: ask })] })
  const { result } = await call(s, ['approval', 'session-1'])
  assert.deepEqual(result, {
    session: 'session-1',
    center: null,
    project: '演示项目',
    approval: { id: 'approval-1', kind: 'edit', command: '旧文 → 新文', reason: '修改说明.txt' }
  })
  const text = JSON.stringify(result)
  assert.ok(!text.includes('私有目录') && !text.includes('子目录'))
  const plain = await call(
    state({
      sessions: [
        session({
          approval: { id: 'approval-2', command: 'ls', cwd: '/tmp', reason: '' }
        })
      ]
    }),
    ['approval', 'session-1']
  )
  assert.equal((plain.result as { approval: { kind: string } }).approval.kind, 'command')
  await expectError(['approval', 'no-such'], undefined, s)
  const idle = state({ sessions: [session()] })
  await expectError(['approval', 'session-1'], undefined, idle)
})

test('approve 和 reject 必须使用当前有效的审批编号', async () => {
  const ask = { id: 'approval-1', command: 'ls', cwd: '/tmp', reason: '' }
  const s = state({ sessions: [session({ approval: ask })] })
  const yes = await call(s, ['approve', 'approval-1'])
  assert.deepEqual(yes.calls, [{ type: 'approve', id: 'approval-1', accept: true, via: 'control' }])
  assert.deepEqual(yes.result, {
    id: 'approval-1',
    accepted: true,
    session: 'session-1',
    project: '演示项目'
  })
  const no = await call(s, ['reject', 'approval-1'])
  assert.deepEqual(no.calls, [{ type: 'approve', id: 'approval-1', accept: false, via: 'control' }])
  await expectError(['approve', 'expired'], undefined, s)
  const idle = state({ sessions: [session()] })
  await expectError(['approve', 'approval-1'], undefined, idle)
})

test('无头会话授权需要显式确认，区分下轮策略与当轮执行权限，中转拒绝升权', async () => {
  const ask = { id: 'pending', command: 'echo PRIVATE', cwd: '/tmp', reason: '' }
  const s = state({ sessions: [session({ access: 'ask', approval: ask })] })
  const on = state({ sessions: [session({ access: 'session' })] })
  const list = await call(s, ['sessions'])
  assert.doesNotMatch(JSON.stringify(list.result), /PRIVATE/)
  assert.match(JSON.stringify(list.result), /"access":"ask"/)
  const granted = await call(s, ['session-access', 'on', 'session-1', 'confirm'], undefined, on)
  assert.deepEqual(granted.calls, [{ type: 'setSessionAccess', id: 'session-1', fullAccess: true }])
  assert.deepEqual(granted.result, {
    id: 'session-1',
    access: 'session',
    fullAccess: false,
    ended: false
  })
  const decision = await call(s, ['approve-session', 'pending', 'confirm'], undefined, on)
  assert.deepEqual(decision.calls, [
    { type: 'approve', id: 'pending', accept: true, scope: 'session', via: 'control' }
  ])
  const revoke = await call(on, ['session-access', 'off', 'session-1'], undefined, state())
  assert.deepEqual(revoke.calls, [{ type: 'setSessionAccess', id: 'session-1', fullAccess: false }])
  for (const args of [
    ['approve-session', 'pending'],
    ['session-access', 'on', 'session-1'],
    ['approve-session', 'pending', 'yes']
  ])
    await expectError(args, undefined, s)
  const relay = state({ sessions: [session({ access: 'relay', approval: ask })] })
  await expectError(['session-access', 'on', 'session-1', 'confirm'], undefined, relay)
  await expectError(['approve-session', 'pending', 'confirm'], undefined, relay)
})

test('cancel 停止指定会话', async () => {
  const s = state({ sessions: [session()] })
  const { calls, result } = await call(s, ['cancel', 'session-1'])
  assert.deepEqual(calls, [{ type: 'cancel', id: 'session-1' }])
  assert.deepEqual(result, { cancelled: true, id: 'session-1', project: '演示项目' })
  await expectError(['cancel', 'no-such'])
})

test('clear-history 必须显式确认，失败原因原样提示', async () => {
  const s = state({ client: center({ chats: 2 }) })
  await expectError(['clear-history'], undefined, s)
  await expectError(['clear-history', 'yes'], undefined, s)
  const ok = await call(s, ['clear-history', 'confirm'], undefined, state())
  assert.deepEqual(ok.calls, [{ type: 'clearHistory' }])
  assert.deepEqual(ok.result, { cleared: true, remainingChats: 0 })
  await assert.rejects(
    workCommand(harness(s, '有任务正在进行，请等它结束或先停止。').ctx, ['clear-history', 'confirm']),
    (e: unknown) => e instanceof CommandError && e.message.includes('有任务正在进行')
  )
})

test('keep-command 只处理被手动修改过的启动命令', async () => {
  const s = state({ nativeCommands: { pi: 'changed' } })
  const { calls, result } = await call(s, ['keep-command', 'pi'])
  assert.deepEqual(calls, [{ type: 'keepCommand', target: 'pi' }])
  assert.deepEqual(result, { kept: 'pi' })
  await expectError(['keep-command', 'pi'], undefined, state())
  await expectError(['keep-command', 'gemini'])
  await expectError(['keep-command'])
})

test('project 只显示项目名和编号，不输出路径', async () => {
  const s = state({
    workspace: { id: 'ws-1', name: '演示项目', path: '/home/user/私有目录/演示项目' },
    native: {
      status: 'armed',
      grantId: 'grant-1',
      fullAccess: false,
      path: '/home/user/私有目录/演示项目',
      providers: ['pi']
    },
    client: center()
  })
  const { result } = await call(s, ['project'])
  assert.deepEqual(result, {
    workspace: { id: 'ws-1', name: '演示项目' },
    center: { id: 'center-1', name: '主机名' },
    grantId: 'grant-1',
    fullAccess: false,
    providers: ['pi']
  })
  assert.ok(!JSON.stringify(result).includes('私有目录'))
  const empty = await call(state(), ['project'])
  assert.deepEqual(empty.result, {
    workspace: null,
    center: null,
    grantId: null,
    fullAccess: false,
    providers: []
  })
})

test('full-access 需要手动传入当前项目的授权标识', async () => {
  const base = state({
    workspace: { id: 'ws-1', name: '演示项目', path: '/私密/演示项目' },
    native: {
      status: 'armed',
      grantId: 'grant-1',
      fullAccess: false,
      path: '/私密/演示项目',
      providers: ['pi']
    },
    client: center()
  })
  const grant = await call(base, ['full-access', 'on', 'grant-1'])
  assert.deepEqual(grant.calls, [{ type: 'setFullAccess', fullAccess: true, grantId: 'grant-1' }])
  assert.deepEqual(grant.result, { grantId: 'grant-1', fullAccess: false, project: '演示项目' })
  const opened = harness(base)
  opened.ctx.act = async () => ({
    ...base,
    native: { ...base.native, fullAccess: true }
  })
  const on = await workCommand(opened.ctx, ['full-access', 'on', 'grant-1'])
  assert.deepEqual(on, { grantId: 'grant-1', fullAccess: true, project: '演示项目' })
  const revoke = await call({ ...base, native: { ...base.native, fullAccess: true } }, [
    'full-access',
    'off',
    'grant-1'
  ])
  assert.deepEqual(revoke.calls, [{ type: 'setFullAccess', fullAccess: false, grantId: 'grant-1' }])
  await expectError(['full-access', 'on', 'wrong-id'], undefined, base)
  await expectError(['full-access', 'maybe', 'grant-1'], undefined, base)
  await expectError(['full-access', 'off', 'grant-1'], undefined, base)
  await expectError(['full-access', 'on'], undefined, base)
  await expectError(['full-access', 'on', 'grant-1'], undefined, state())
  await expectError(['--json'], undefined, base)
})

test('未知命令和多余参数一律拒绝', async () => {
  await expectError([])
  await expectError(['no-such'])
  await expectError(['update-source'])
  await expectError(['update-source', 'source-1', 'confirm'])
  await expectError(['centers', 'extra'])
  await expectError(['sessions', '--json'])
  await expectError(['pair', 'name', 'extra'], INVITE)
})
