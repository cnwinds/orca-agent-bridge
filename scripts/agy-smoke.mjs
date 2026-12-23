// 仅手动运行。会使用本机 agy 登录发起一轮真实低推理强度请求。
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { agyCatalog, verifiedAgy } from '../src/antigravity/catalog.ts'
import { AntigravitySession } from '../src/antigravity/session.ts'
import { WorkTools } from '../src/antigravity/work.ts'
import { supportsEffort } from '../src/core/models.ts'
import { probeCodex } from '../src/core/platform.ts'

if (process.env.ORCA_TEST_AGY !== '1') {
  console.log('跳过真实 Antigravity 测试。如需使用本机登录发起一轮请求，请设置 ORCA_TEST_AGY=1。')
} else {
  await smoke()
}

async function smoke() {
  assert.ok(process.platform === 'win32', '此测试需要 Windows PowerShell。')
  const { binary, version } = await probeCodex()
  const catalog = await agyCatalog()
  const model = catalog.data.find((row) => supportsEffort(row, 'low'))?.model
  assert.ok(model, '当前没有提供 low 推理强度的模型，未发送请求。')
  console.log('Antigravity CLI', verifiedAgy, model, 'low /', version)

  const parent = realpathSync.native(tmpdir())
  const workspace = realpathSync.native(mkdtempSync(join(parent, 'agy-smoke-')))
  const marker = randomBytes(8).toString('hex')
  const command = 'Get-Content -Raw copy.txt'
  const turn = randomUUID()
  const calls = []
  const events = []
  let active = true
  let ready = false
  let reply = ''
  let streamed = ''
  let failure = ''
  const tools = new WorkTools({
    binary,
    workspace,
    fullAccess: true,
    active: () => active,
    request(_ask, answer) {
      answer(false)
    },
    event(event) {
      events.push(event)
    }
  })
  const agent = new AntigravitySession({
    model,
    fullAccess: true,
    windows: true,
    emit(event) {
      if (event.type === 'ready') ready = event.model === model
      if (event.type === 'delta') streamed += event.text
      if (event.type === 'complete') reply = event.text
      if (event.type === 'failure' || event.type === 'closed') failure = event.text
    },
    fatal(message) {
      failure = message
    },
    async tool({ id, turn: requestTurn, tool, args }) {
      // 即使模型偏离请求，也只允许按顺序执行这三个确切操作。
      const step = calls.length
      const allowed =
        active &&
        requestTurn === turn &&
        ((step === 0 && tool === 'read_file' && args.path === 'marker.txt') ||
          (step === 1 && tool === 'write_file' && args.path === 'copy.txt' && args.content === marker) ||
          (step === 2 && tool === 'run_command' && args.command === command))
      let error = true
      let output = 'Only the three requested operations, in order, are permitted.'
      if (allowed) {
        try {
          output = await tools.run(tool, args)
          error = false
          calls.push({ tool, output })
          console.log('工作机已执行', tool)
        } catch {
          failure = '工作机执行 ' + tool + ' 失败。'
          output = 'Workstation tool failed.'
        }
      } else {
        console.log('拒绝预期外的工具调用，等待步骤', step + 1)
      }
      agent.result({ id, turn: requestTurn, output, error })
    }
  })
  const timer = setTimeout(() => {
    failure = '实际请求超时。'
    active = false
    tools.close()
    agent.cancel()
    agent.close()
  }, 120000)
  try {
    writeFileSync(join(workspace, 'marker.txt'), marker, { flag: 'wx', mode: 0o600 })
    await agent.start()
    assert.ok(ready && active, failure || '模型未就绪。')
    const prompt = [
      'Use call_mcp_tool with ServerName "bridge" for exactly these three operations in order. Wait for each result. Do not use other tools.',
      '1. ToolName "read_file", Arguments {"path":"marker.txt"}.',
      '2. ToolName "write_file", Arguments with path "copy.txt" and content equal to the exact text from step 1 (no newline).',
      '3. ToolName "run_command", Arguments {"command":"' + command + '"} exactly.',
      'Reply with only the marker printed by step 3, without formatting.'
    ].join('\n')
    await agent.send(prompt, 'low', model, turn)
    assert.ok(!failure, failure)
    assert.deepEqual(
      calls.map((c) => c.tool),
      ['read_file', 'write_file', 'run_command']
    )
    assert.ok(calls[0].output === marker, '读取内容不一致。')
    assert.ok(readFileSync(join(workspace, 'copy.txt'), 'utf8') === marker, '临时副本内容不一致。')
    assert.ok(calls[2].output.includes(marker), '命令结果缺少标记。')
    const [start, end] = events
    assert.ok(
      events.length === 2 &&
        start.status === 'inProgress' &&
        end.status === 'completed' &&
        start.id === end.id &&
        end.cwd === workspace &&
        end.text === command &&
        end.exitCode === 0 &&
        end.output?.trim() === marker,
      '工作机命令事件缺失或内容不一致。'
    )
    assert.ok(reply.trim() === marker && streamed === reply, '回复或流式输出与标记不一致。')
    console.log('通过。真实 ACP 一轮，工作机读取、写入、命令输出、命令事件和流式回复一致。')
  } finally {
    clearTimeout(timer)
    active = false
    agent.close()
    tools.close()
    assert.ok(dirname(workspace) === parent && basename(workspace).startsWith('agy-smoke-'))
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  }
}
