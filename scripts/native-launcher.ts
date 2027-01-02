// 直接使用发布包启动器验证真实 stdio、目录探测和本机分流，无需运行桌面应用。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import type { Controller } from '../src/core/controller.ts'

type Packet = Record<string, any>
export type Reply = { text: string; error: string; aborted: boolean; events: Packet[] }

// 与 Orca 新建 Pi Chat 使用相同的命令和参数。
export function piChat(exe: string, cwd: string, env: NodeJS.ProcessEnv, extra: string[] = []) {
  const child = spawn(exe, ['--orca-pi', '--mode', 'rpc', ...extra], {
    cwd,
    env,
    stdio: 'pipe',
    windowsHide: true
  })
  const frames: Packet[] = []
  const reader = createInterface({ input: child.stdout })
  reader.on('line', (line) => frames.push(JSON.parse(line)))
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text))
  child.stdin.on('error', () => {})
  const exited = once(child, 'exit')
  // 退出时管道里可能还有最后几帧，等输出全部读完再判断。
  let drained = false
  reader.on('close', () => (drained = true))
  let seq = 0
  async function wait(check: (e: Packet) => boolean, from = 0) {
    for (let i = 0; i < 1200; i++) {
      const found = frames.slice(from).find(check)
      if (found) return found
      if (drained) break
      await delay(15)
    }
    throw Error('等待启动器应答失败，进程状态 ' + child.exitCode + ' ' + stderr.trim())
  }
  async function rpc(type: string, fields: Packet = {}) {
    const id = 'r' + ++seq
    child.stdin.write(JSON.stringify({ id, type, ...fields }) + '\n')
    return wait((e) => e.type === 'response' && e.id === id)
  }
  // 发出消息并等这一轮结算。
  function prompt(message: string, images?: Packet[]) {
    const reply = exchange(message, images)
    // 先断言审批再等答复时，不让这里的拒绝盖住真正的失败原因。
    reply.catch(() => {})
    return reply
  }
  async function exchange(message: string, images?: Packet[]): Promise<Reply> {
    const from = frames.length
    const accepted = await rpc('prompt', { message, images })
    assert.equal(accepted.success, true, accepted.error)
    await wait((e) => e.type === 'agent_settled', from)
    const events = frames.slice(from)
    const last = events.find((e) => e.type === 'message_end' && e.message.role === 'assistant')!.message
    return {
      text: typeof last.content === 'string' ? last.content : '',
      error: last.errorMessage ?? '',
      aborted: last.stopReason === 'aborted',
      events
    }
  }
  return {
    rpc,
    async access(value: string) {
      const from = frames.length
      const pending = prompt('/bridge-permissions')
      const card = await wait((p) => p.type === 'extension_ui_request' && p.method === 'select', from)
      assert.ok(card.options.includes(value))
      card.answered = true
      child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: card.id, value }) + '\n')
      if (value === '本会话完全访问') {
        const result = await pending
        assert.match(result.text, /立即生效/)
        assert.ok(!result.events.some((e) => e.method === 'confirm'))
        return
      }
      const confirm = await wait(
        (p) => p.type === 'extension_ui_request' && p.method === 'confirm',
        from
      )
      assert.notEqual(confirm.id, card.id)
      child.stdin.write(
        JSON.stringify({ type: 'extension_ui_response', id: confirm.id, confirmed: true }) + '\n'
      )
      assert.match((await pending).text, value.startsWith('撤销') ? /已撤销/ : /立即生效/)
    },
    async answerApproval(relay = false, value = '允许本次') {
      const card = await wait(
        (p) => p.type === 'extension_ui_request' && p.method === 'select' && !p.answered
      )
      card.answered = true
      assert.match(card.message, /marker\.txt/)
      assert.deepEqual(
        card.options,
        relay ? ['允许本次', '拒绝'] : ['允许本次', '本会话完全访问', '本项目完全访问', '拒绝']
      )
      const from = frames.length
      child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: card.id, value }) + '\n')
      if (value !== '本项目完全访问') return
      const { id } = await wait((p) => p.type === 'extension_ui_request' && p.method === 'confirm', from)
      child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id, confirmed: true }) + '\n')
    },
    prompt,
    async models(): Promise<{ provider: string; id: string; name: string }[]> {
      return (await rpc('get_available_models')).data.models
    },
    // alias 是目录里的完整标识，由服务名和模型摘要组成。
    async select(alias: string, level?: string) {
      const at = alias.indexOf('/')
      const picked = await rpc('set_model', {
        provider: alias.slice(0, at),
        modelId: alias.slice(at + 1)
      })
      assert.equal(picked.success, true, picked.error)
      if (!level) return
      const set = await rpc('set_thinking_level', { level })
      assert.equal(set.success, true, set.error)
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

// 会话开始前检查启动器自身的分流规则，全程不能占用中心会话。
export async function checkLauncher(
  exe: string,
  other: string,
  env: NodeJS.ProcessEnv,
  work: Controller
) {
  const run = (cwd: string, ...args: string[]) =>
    spawnSync(exe, args, { cwd, env, input: '', timeout: 8000, encoding: 'utf8', windowsHide: true })
  const wd = work.snapshot().native.path
  assert.equal(run(wd, '--orca-pi', '--version').stdout.trim(), '1.8.0')
  // 旧版本写入的前缀不能传给本机 Codex。
  for (const args of [['--version'], ['--orca-workspace', '--version']])
    assert.equal(run(wd, ...args).stdout.trim(), work.snapshot().version)
  for (const old of ['--orca-cursor', '--orca-antigravity']) {
    const result = run(wd, old)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /已移到 Pi Chat/)
  }
  // 终端方式不能接入中心，提示改用 Chat。
  const terminal = run(wd, '--orca-pi', '--model', 'dsh/model')
  assert.equal(terminal.status, 1)
  assert.match(terminal.stderr, /以聊天或 CLI 打开/)
  assert.match(run(wd, '--orca-pi', '--mode', 'rpc', '--tools', 'bash').stderr, /不支持自定义工具/)
  const missing = piChat(exe, wd, env, ['--session', 'old.jsonl'])
  try {
    assert.match((await missing.rpc('get_state')).error, /无法读取这份聊天记录/)
  } finally {
    await missing.close()
  }
  const outside = piChat(exe, other, env)
  try {
    assert.match((await outside.prompt('不应执行')).error, /不是本机 Orca 中的项目/)
  } finally {
    await outside.close()
  }
  // Orca 在临时目录探测模型，只能读取目录。
  const probe = piChat(exe, other, env, ['--no-session', '--no-tools'])
  try {
    assert.ok((await probe.models()).length > 0)
    assert.equal((await probe.rpc('prompt', { message: '不应发出' })).success, false)
  } finally {
    await probe.close()
  }
  assert.equal(work.snapshot().native.status, 'armed')
  assert.deepEqual(work.snapshot().sessions, [])
}
