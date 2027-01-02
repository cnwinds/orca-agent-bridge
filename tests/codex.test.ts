import { test, type TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { CodexSession } from '../src/core/codex.ts'
import type { CodexEvent, StartOptions } from '../src/core/api.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { Diagnostics, sanitize } from '../src/core/diagnostics.ts'

function fixture(t: TestContext, scenario = 'test', overrides: Partial<StartOptions> = {}) {
  const events: CodexEvent[] = []
  // Node 以测试脚本代替实际的 codex app-server。
  const agent = new CodexSession({
    binary: process.execPath,
    cwd: fileURLToPath(new URL('./fixtures/', import.meta.url)),
    workspace: 'D:\\company\\repo',
    env: { SCENARIO: scenario },
    environmentId: 'office',
    token: 'token-must-not-go-to-ui',
    endpoint: 'ws://127.0.0.1:12345',
    model: '',
    emit: (event) => events.push(event),
    ...overrides
  })
  t.after(() => agent.close())
  async function next<K extends CodexEvent['type']>(type: K) {
    const deadline = Date.now() + 4500
    while (!events.some((e) => e.type === type) && Date.now() < deadline) {
      if (events.some((e) => e.type === 'closed')) throw Error('进程提前退出 ' + JSON.stringify(events))
      await sleep(8)
    }
    const match = events.find((e) => e.type === type)
    assert.ok(match, JSON.stringify(events))
    return match as Extract<CodexEvent, { type: K }>
  }
  return { agent, events, next }
}

test('工作机根目录绑定、连续两轮增量与过期事件隔离', async (t) => {
  const { agent, events, next } = fixture(t)
  await agent.start()
  assert.equal((await next('ready')).model, 'test-codex')
  for (let i = 1; i <= 2; i++) {
    events.length = 0
    await agent.send('stale')
    assert.equal((await next('complete')).text, '状态正常 ' + i)
    assert.deepEqual(
      events.filter((e) => e.type === 'delta').map((e) => e.text),
      ['状态', '正常']
    )
  }
  agent.close()
  await assert.rejects(agent.send('other'), /建立会话/)
})

test('Codex 不同进度消息分段，同一条的流式片段连续', async (t) => {
  const { agent, events, next } = fixture(t)
  await agent.start()
  await agent.send('progress')
  const result = await next('complete')
  const stream = events
    .filter((e) => e.type === 'delta')
    .map((e) => e.text)
    .join('')
  assert.equal(stream, '先检查。\n\n正在测试。\n\n测试通过。')
  assert.equal(result.text, '测试通过。')
})

test('不传递未授权的 RPC、外部路径、额外权限或非选中设备的审批', async (t) => {
  const { agent, events, next } = fixture(t)
  await agent.start()
  await agent.send('policy')
  await next('complete')
  assert.ok(events.some((e) => e.type === 'tool' && e.text.includes('逐次审批模式限制联网')))
  assert.equal(
    events.some((e) => e.type === 'approval'),
    false
  )
})

test('完全访问必须由 Codex 确认策略，不自动接受上游额外授权', async (t) => {
  for (const mode of ['full-locked', 'full-ask']) {
    await assert.rejects(fixture(t, mode, { fullAccess: true }).agent.start(), /未确认/)
  }
  const { agent, events, next } = fixture(t, 'full', { fullAccess: true })
  await agent.start()
  assert.equal((await next('ready')).fullAccess, true)
  await agent.send('approval')
  assert.equal((await next('complete')).text, 'decline')
  assert.ok(!events.some((e) => e.type === 'approval'))
  assert.match((await next('tool')).text, /额外权限/)
})

test('命令审批仅生效一次，同时提出的审批依次显示', async (t) => {
  const { agent, events, next } = fixture(t)
  await agent.start()
  for (const approve of [true, false]) {
    events.length = 0
    await agent.send('double')
    const prompt = await next('approval')
    await sleep(50)
    assert.equal(events.filter((e) => e.type === 'approval').length, 1)
    assert.equal(prompt.command, 'Get-Content notes.txt')
    assert.equal(prompt.cwd, 'D:\\company\\repo')
    assert.throws(() => agent.approve('past', true), /失效/)
    agent.approve(prompt.id, approve)
    assert.throws(() => agent.approve(prompt.id, approve), /失效/)
    const second = events.filter((e) => e.type === 'approval')[1]
    assert.equal(second.command, 'Get-Content second.txt')
    agent.approve(second.id, !approve)
    assert.equal((await next('complete')).text, approve ? 'accept, decline' : 'decline, accept')
  }
})

test('中断等待审批的回合，仍可在同一线程继续', async (t) => {
  const { agent, next } = fixture(t)
  await agent.start()
  await agent.send('approval')
  const approval = await next('approval')
  await assert.rejects(agent.send('wrong'), /进行/)
  agent.cancel()
  assert.match((await next('failure')).text, /取消/)
  assert.throws(() => agent.approve(approval.id, true), /失效/)
  await agent.send('later')
  await next('complete')
})

test('网关和协议错误不泄漏令牌', async (t) => {
  const { agent, events, next } = fixture(t)
  await agent.start()
  await assert.rejects(agent.send('rpc-error'), (e) => !String(e).includes('token-must-not-go-to-ui'))
  await agent.send('failure')
  await next('failure')
  assert.doesNotMatch(JSON.stringify(events), /token-must-not-go-to-ui/)
})

test('不接受非回环执行器、测试服务或中心本机别名', async (t) => {
  for (const patch of [
    { endpoint: 'ws://192.168.1.1:1234' },
    { environmentId: 'local' },
    { testEndpoint: 'http://192.168.1.1/v1' }
  ]) {
    await assert.rejects(fixture(t, 'test', patch).agent.start(), /配置|回环/)
  }
})

test('拒绝 API Key、第三方、中心目录回落与不安全沙箱', async (t) => {
  for (const mode of ['key', 'external', 'redirect', 'unsafe']) {
    await assert.rejects(fixture(t, mode).agent.start(), /ChatGPT|未确认/)
  }
})

const linuxRoot = '/srv/bridge-lab'
const remoteEnv = { environmentId: 'office', cwd: linuxRoot, runtimeWorkspaceRoots: [linuxRoot] }

function remoteStart(t: TestContext, response: Record<string, unknown>, fullAccess = false) {
  const mode = fullAccess ? 'full' : 'test'
  return fixture(t, mode, {
    workspace: linuxRoot,
    fullAccess,
    env: { SCENARIO: mode, TEST_WORKSPACE: linuxRoot, TEST_THREAD_START: JSON.stringify(response) }
  })
}

test('跨系统 Codex 在顶层根目录为空时用线程中的唯一工作机环境确认项目', async (t) => {
  for (const full of [true, false]) {
    const { agent, next } = remoteStart(
      t,
      {
        runtimeWorkspaceRoots: [],
        thread: { id: 'thread-main', environments: [remoteEnv] }
      },
      full
    )
    await agent.start()
    assert.equal(!!(await next('ready')).fullAccess, full)
  }
})

test('跨系统 Codex 拒绝缺失、冲突或越界的环境，以及错误的权限和模型来源', async (t) => {
  const env = (value: unknown) => ({ id: 'thread-main', environments: value })
  const valid = { runtimeWorkspaceRoots: [], thread: env([remoteEnv]) }
  for (const response of [
    { runtimeWorkspaceRoots: [] },
    { ...valid, thread: env([]) },
    { ...valid, thread: env([remoteEnv, remoteEnv]) },
    { ...valid, thread: env([{ ...remoteEnv, environmentId: 'local' }]) },
    { ...valid, thread: env([{ ...remoteEnv, cwd: '/srv/other' }]) },
    { ...valid, thread: env([{ ...remoteEnv, runtimeWorkspaceRoots: ['/srv'] }]) },
    { ...valid, thread: env([{ ...remoteEnv, runtimeWorkspaceRoots: [linuxRoot, '/srv'] }]) },
    { ...valid, runtimeWorkspaceRoots: ['/srv/other'] },
    {
      ...valid,
      runtimeWorkspaceRoots: [linuxRoot],
      thread: env([{ ...remoteEnv, environmentId: 'other' }])
    },
    { ...valid, modelProvider: 'other' },
    { ...valid, sandbox: { type: 'readOnly' } },
    { ...valid, approvalPolicy: 'on-request' }
  ]) {
    const { agent, events } = remoteStart(t, response, true)
    await assert.rejects(agent.start(), /未确认/)
    assert.ok(!events.some((event) => event.type === 'ready'))
  }
})

test('格式错误的一行只记警告，本轮照常完成，同一会话可继续', async (t) => {
  const diagnostics = new Diagnostics(new DiagnosticStore(undefined, sanitize))
  const trace = diagnostics.begin('center', 'stream', { agent: 'codex' })
  const { agent, events, next } = fixture(t, 'test', { trace: () => trace })
  await agent.start()
  await agent.send('bad-frame')
  assert.equal((await next('complete')).text, '状态正常 1')
  const { rows } = await diagnostics.query({}, [])
  assert.deepEqual(
    rows.map((r) => [r.code, r.level]),
    [['STREAM_INVALID_JSON', 'warning']]
  )
  events.length = 0
  await agent.send('again')
  assert.equal((await next('complete')).text, '状态正常 2')
})

test('进程日志中的重试显示真实次数，取消后同一会话可继续', async (t) => {
  const { agent, events, next } = fixture(t)
  await agent.start()
  await agent.send('retry-log', undefined, undefined, { responseWait: true })
  const { phase, attempt, maxAttempts } = (await next('responseWait')) as Record<string, unknown>
  assert.deepEqual([phase, attempt, maxAttempts], ['retrying', 1, 5])
  agent.cancel()
  assert.match((await next('failure')).text, /取消/)
  assert.doesNotMatch(JSON.stringify(events), /token-must-not-go-to-ui/)
  events.length = 0
  await agent.send('later')
  assert.equal((await next('complete')).text, '状态正常 2')
})

test('同轮握手已经恢复，首段文字在两秒后到达也不显示重试', async (t) => {
  const { agent, events, next } = fixture(t)
  await agent.start()
  await agent.send('retry-recovered', undefined, undefined, { responseWait: true })
  assert.equal((await next('complete')).text, '恢复')
  assert.ok(!events.some((e) => e.type === 'responseWait'))
})

test('进程退出或执行器断开时结束当前会话', async (t) => {
  for (const message of ['exit', 'disconnect']) {
    const { agent, next } = fixture(t)
    await agent.start()
    await agent.send(message)
    await next('closed')
    await assert.rejects(agent.send('again'), /建立会话/)
  }
})

test('显式接受或拒绝单次受控编辑，同时提出的第二项随后单独确认', async (t) => {
  const { agent, events, next } = fixture(t)
  await agent.start()
  for (const mode of ['edit', 'edit-create', 'edit-reject']) {
    events.length = 0
    await agent.send(mode)
    const prompt = await next('edit')
    await sleep(50)
    assert.equal(prompt.path, 'src/main.ts')
    assert.equal(prompt.before, mode === 'edit-create' ? '' : 'old')
    assert.equal(prompt.after, 'new')
    assert.throws(() => agent.approve('wrong-id', true), /失效/)
    assert.equal(events.filter((e) => e.type === 'edit').length, 1)
    agent.approve(prompt.id, mode !== 'edit-reject')
    const second = events.filter((e) => e.type === 'edit')[1]
    agent.approve(second.id, false)
    assert.equal(
      (await next('complete')).text,
      (mode === 'edit-reject' ? 'not applied' : 'applied') + ', not applied'
    )
    assert.throws(() => agent.approve(prompt.id, true), /失效/)
  }
})

test('Codex 只向支持实时授权的工作机查询，查询取消和过期回执不影响下一轮', async (t) => {
  const queries: string[] = []
  const { agent, events, next } = fixture(t, 'live-edits', { queryAccess: (id) => queries.push(id) })
  await agent.start()
  await agent.send('query-invalid')
  assert.match((await next('complete')).text, /无法核对工作机权限/)
  assert.deepEqual(queries, [])
  const query = async (message: string) => {
    events.length = 0
    const at = queries.length
    await agent.send(message)
    for (let n = 0; n < 200 && queries.length === at; n++) await sleep(10)
    assert.equal(queries.length, at + 1)
    return queries[at]
  }
  const stale = await query('query-cancel')
  agent.cancel()
  await next('failure')
  for (const full of [false, true]) {
    const id = await query('query-current')
    agent.accessResult(stale, !full)
    agent.accessResult(id, full)
    agent.accessResult(id, !full)
    assert.match((await next('complete')).text, full ? /已获完全访问/ : /逐次审批/)
  }
  for (const ok of [false, true]) {
    events.length = 0
    await agent.send('edit-long')
    const edit = await next('edit')
    assert.equal(edit.after.length, 5000)
    agent.approve(edit.id, ok, ok ? undefined : 'preview_limit')
    assert.match((await next('complete')).text, ok ? /完成本次文本写入/ : /3000 字符/)
  }
})

test('主动阻止无效编辑并使中断回合的写入审批失效', async (t) => {
  const { agent, events, next } = fixture(t)
  await agent.start()
  await agent.send('edit-invalid')
  await next('complete')
  assert.equal(
    events.some((e) => e.type === 'edit'),
    false
  )
  await agent.send('edit-cancel')
  const request = await next('edit')
  agent.cancel()
  assert.match((await next('failure')).text, /取消/)
  assert.throws(() => agent.approve(request.id, true), /失效/)
})

test('仅在明确指定且与配置一致时使用本地模拟模型', async (t) => {
  const testEndpoint = 'http://127.0.0.1:13337/v1'
  const { agent, next } = fixture(t, 'mock', { testEndpoint })
  await agent.start()
  await next('ready')
  await assert.rejects(fixture(t, 'mock').agent.start(), /ChatGPT/)
  await assert.rejects(
    fixture(t, 'mock', { testEndpoint: 'http://127.0.0.1:13338/v1' }).agent.start(),
    /模拟服务/
  )
  await assert.rejects(fixture(t, 'test', { testEndpoint }).agent.start(), /模拟服务/)
})

test('审批等待超过半小时仍然有效，用户取消后拒绝迟到的写入答复', async (t) => {
  const { agent, next } = fixture(t)
  await agent.start()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await agent.send('edit-cancel')
  const edit = await next('edit')
  t.mock.timers.tick(31 * 60_000)
  agent.approve(edit.id, false)
  agent.cancel()
  assert.throws(() => agent.approve(edit.id, true), /失效/)
  assert.match((await next('failure')).text, /取消/)
})

test('子任务仍在执行时本轮不算完成，它的命令也要在工作机确认', async (t) => {
  const { agent, events, next } = fixture(t, 'persist', { persist: true })
  await agent.start()
  const ready = await next('ready')
  assert.deepEqual([ready.thread, ready.resumed], ['thread-main', false])
  await agent.send('agents')
  const prompt = await next('approval')
  const [started] = events.filter((e) => e.type === 'agents')
  assert.deepEqual(
    started.running.map(({ id, name }) => [id, name]),
    [['thread-child', 'scout']]
  )
  assert.ok(!events.some((e) => e.type === 'complete'))
  await assert.rejects(agent.send('again'), /进行/)
  agent.approve(prompt.id, true)
  assert.equal((await next('complete')).text, '主任务已答复')
  assert.equal(events.filter((e) => e.type === 'approval').length, 1)
  const settled = events.filter((e) => e.type === 'agents').at(-1)!
  assert.deepEqual(settled, { type: 'agents', running: [], ended: { 'thread-child': 'completed' } })
  assert.doesNotMatch(JSON.stringify(events), /子任务的内容/)
})

test('停止时一并停下子任务，旧版工作机只收到文字说明', async (t) => {
  const { agent, events, next } = fixture(t)
  await agent.start()
  await agent.send('agents')
  const prompt = await next('approval')
  agent.cancel()
  assert.match((await next('failure')).text, /取消/)
  assert.throws(() => agent.approve(prompt.id, true), /失效/)
  assert.ok(!events.some((e) => e.type === 'agents'))
  assert.deepEqual(
    events
      .filter((e) => e.type === 'tool' && e.text.includes('scout'))
      .map((e) => 'text' in e && e.text),
    ['子任务 scout 已开始。', '子任务 scout 已停止。']
  )
  events.length = 0
  await agent.send('later')
  await next('complete')
})

test('恢复会话时重新核对权限并绑定工作机，无法恢复时新建', async (t) => {
  const options = { persist: true, resume: 'thread-saved' }
  const { agent, next } = fixture(t, 'resume', options)
  await agent.start()
  const ready = await next('ready')
  assert.deepEqual([ready.thread, ready.resumed], ['thread-saved', true])
  await agent.send('继续')
  await next('complete')
  await agent.send('再继续')
  for (const mode of ['resume-missing', 'resume-unsafe', 'resume-bound']) {
    const other = fixture(t, mode, options)
    await other.agent.start()
    const ready = await other.next('ready')
    assert.deepEqual([ready.thread, ready.resumed], ['thread-main', false])
  }
  for (const patch of [{ resume: 'thread-saved' }, { persist: true, resume: '../x' }])
    await assert.rejects(fixture(t, 'resume', patch).agent.start(), /无效/)
})

test('图片和补充的早先对话随消息一起发送', async (t) => {
  const { agent, next } = fixture(t)
  await agent.start()
  await agent.send('看图', undefined, undefined, {
    images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
    context: '早先的对话'
  })
  assert.equal((await next('complete')).text, '早先的对话\n\nCurrent message:\n看图')
})

test('清除中心的会话时，已不存在的也算清除，失败的保留', async (t) => {
  const agent = new CodexSession({
    catalogOnly: true,
    binary: process.execPath,
    cwd: fileURLToPath(new URL('./fixtures/', import.meta.url)),
    env: { SCENARIO: 'test' }
  })
  t.after(() => agent.close())
  assert.deepEqual(await agent.forget(['thread-a', 'thread-gone', 'thread-locked']), [
    'thread-a',
    'thread-gone'
  ])
  await agent.exited
  await assert.rejects(fixture(t).agent.forget(['thread-a']), /不能删除/)
})
