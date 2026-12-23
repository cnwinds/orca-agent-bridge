// 直接使用发布包启动器验证真实 stdio、逐次审批、取消和本地分流，无需运行桌面应用。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import type { Controller } from '../src/core/controller.ts'
import { dirname } from 'node:path'
const catalogArgs = [
  '-c',
  'project_root_markers=[]',
  '-c',
  'approval_policy=on-request',
  '-c',
  'features.plugins=false',
  'app-server'
]

type Frame = {
  id?: number
  method?: string
  error?: unknown
  result?: { userAgent?: string; thread?: { id: string }; turn?: { id: string } }
  params?: {
    turn?: { status: string }
    delta?: string
    item?: { id: string; type: string; exitCode?: number; aggregatedOutput?: string }
  }
}
export function launcher(
  exe: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  args = ['-c', 'features.hooks=false', 'app-server']
) {
  const child = spawn(exe, ['--orca-workspace', ...args], {
    cwd,
    env,
    stdio: 'pipe',
    windowsHide: true
  })
  const frames: Frame[] = []
  const reader = createInterface({ input: child.stdout })
  reader.on('line', (line) => frames.push(JSON.parse(line)))
  child.stderr.resume()
  child.stdin.on('error', () => {})
  const exited = once(child, 'exit')
  let seq = 0
  async function wait(check: (e: Frame) => boolean) {
    for (let i = 0; i < 800; i++) {
      const index = frames.findIndex(check)
      if (index >= 0) return frames.splice(index, 1)[0]
      if (child.exitCode !== null) break
      await delay(15)
    }
    throw Error('等待启动器应答失败，进程状态 ' + child.exitCode)
  }
  async function rpc(method: string, params: object = {}) {
    const id = ++seq
    child.stdin.write(JSON.stringify({ method, id, params }) + '\n')
    return wait((e) => e.id === id)
  }
  return {
    rpc,
    wait,
    async init() {
      const answer = await rpc('initialize', {
        clientInfo: { name: 'local_bridge_test', version: '1.0.0' }
      })
      assert.ok(answer.result?.userAgent)
      child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n')
      return answer.result.userAgent
    },
    async close() {
      child.stdin.end()
      const timer = setTimeout(() => child.kill(), 2000)
      try {
        await exited
      } finally {
        clearTimeout(timer)
        reader.close()
      }
    }
  }
}

export async function checkLauncher(
  command: string,
  wd: string,
  other: string,
  env: NodeJS.ProcessEnv,
  work: Controller
) {
  assert.match(command, /^"[^"]+" --orca-workspace$/)
  const exe = command.split('"')[1]
  const blocked = spawnSync(exe, ['--orca-workspace', 'app-server'], {
    cwd: wd,
    env,
    input: '',
    timeout: 5000,
    encoding: 'utf8',
    windowsHide: true
  })
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /授权已失效/)
  const version = spawnSync(exe, ['--orca-workspace', '--version'], {
    cwd: wd,
    env,
    timeout: 5000,
    encoding: 'utf8',
    windowsHide: true
  })
  assert.equal(version.stdout.trim(), work.snapshot().version)
  const local = launcher(exe, other, env)
  try {
    assert.ok(!(await local.init()).includes('orca-device-bridge'))
  } finally {
    await local.close()
  }
}

export async function checkInterruption(
  command: string,
  wd: string,
  env: NodeJS.ProcessEnv,
  work: Controller
) {
  const exe = command.split('"')[1]
  const client = launcher(exe, wd, env)
  const opts = { cwd: wd, sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' }
  try {
    // 带前缀参数时，Orca 在所选项目中探测。只读连接不能发消息或认领授权。
    const catalog = launcher(exe, wd, env, catalogArgs)
    try {
      assert.match(await catalog.init(), /orca-device-bridge/)
      assert.deepEqual((await catalog.rpc('account/read')).result, {
        account: null,
        userId: null,
        requiresOpenaiAuth: false
      })
      assert.ok((await catalog.rpc('model/list')).result)
      assert.ok((await catalog.rpc('thread/start', opts)).error)
      assert.ok((await catalog.rpc('turn/start', {})).error)
      assert.equal(work.snapshot().native.status, 'armed')
    } finally {
      await catalog.close()
    }
    const ordinary = launcher(exe, dirname(wd), env, catalogArgs)
    try {
      assert.doesNotMatch(await ordinary.init(), /orca-device-bridge/)
    } finally {
      await ordinary.close()
    }
    assert.match(await client.init(), /orca-device-bridge/)
    assert.ok((await client.rpc('model/list')).result)
    assert.equal(work.snapshot().native.status, 'armed')
    assert.ok(
      (
        await client.rpc('thread/start', {
          ...opts,
          sandbox: 'danger-full-access',
          approvalPolicy: 'never'
        })
      ).error
    )
    assert.equal(work.snapshot().native.status, 'armed')
    assert.match(work.snapshot().error, /Ask/)
    const threadId = (await client.rpc('thread/start', opts)).result?.thread?.id
    assert.ok(threadId)
    assert.equal(work.snapshot().error, '')
    const duplicate = launcher(exe, wd, env)
    try {
      await duplicate.init()
      assert.ok((await duplicate.rpc('thread/start', opts)).error)
    } finally {
      await duplicate.close()
    }
    assert.equal(work.snapshot().native.status, 'active')
    const turnId = (
      await client.rpc('turn/start', {
        threadId,
        input: [{ type: 'text', text: '测试中断等待审批的读取' }],
        sandboxPolicy: { type: 'readOnly' },
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user'
      })
    ).result?.turn?.id
    assert.ok(turnId)
    for (let i = 0; i < 500 && !work.snapshot().chat.approval; i++) await delay(20)
    const approval = work.snapshot().chat.approval
    assert.ok(approval)
    assert.ok((await client.rpc('turn/interrupt', { threadId, turnId })).result)
    const finished = await client.wait((e) => e.method === 'turn/completed')
    assert.equal(finished.params?.turn?.status, 'interrupted')
    assert.equal(work.snapshot().chat.approval, null)
    assert.equal(work.snapshot().chat.status, 'ready')
    assert.ok((await client.rpc('thread/unsubscribe', { threadId })).result)
  } finally {
    await client.close()
  }
  assert.equal(work.snapshot().native.status, 'idle')
}
