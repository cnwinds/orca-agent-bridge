// 真实 Codex 双进程、真实启动器和回环模拟模型。验证子任务、图片、附件、恢复和清除，不联网，不使用真实登录。
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import { createServer as netServer, type Server } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32, deflateSync, zstdDecompressSync } from 'node:zlib'
import { Controller, type Services } from '../src/core/controller.ts'
import { cleanEnv, probeCodex } from '../src/core/platform.ts'
import { platformLauncher } from '../src/native/install.ts'
import type { Overrides } from '../src/native/orca-commands.ts'
import type { Action, State } from '../src/protocol.ts'
import { piChat } from './native-launcher.ts'

type Body = { model: string; reasoning?: { effort?: string }; input: Record<string, any>[] }
type Out =
  | { text: string; phase?: 'commentary' | 'final_answer' }
  | { exec: string }
  | { call: string; args: object; namespace?: 'functions' }

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('没有可用回环端口')
  return address.port
}

// 随机像素几乎不能压缩，用来得到超过单张上限的图片。
function noise(side: number) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const size = Buffer.alloc(4)
    const sum = Buffer.alloc(4)
    size.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(side, 0)
  header.writeUInt32BE(side, 4)
  header.set([8, 2], 8)
  const pixels = randomBytes((side * 3 + 1) * side)
  for (let y = 0; y < side; y++) pixels[y * (side * 3 + 1)] = 0
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level: 1 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

function services(projects: { id: string; name: string; path: string }[]): Services {
  const secrets = new Map<string, string>()
  return {
    focus: async () => projects[0] ?? null,
    projects: async () => projects,
    getPrefs: async () => ({}),
    save: async () => {},
    notify: () => {},
    secrets: {
      get: async (key) => secrets.get(key) ?? null,
      set: async (key, value) => void secrets.set(key, value),
      delete: async (key) => void secrets.delete(key)
    }
  }
}

test('子任务、图片、附件、恢复与清除', { timeout: 240000 }, async (t) => {
  const { binary, version } = await probeCodex()
  t.diagnostic(version)
  const temp = realpathSync.native(mkdtempSync(join(process.cwd(), 'tmp-selftest-')))
  const folder = (...parts: string[]) => {
    const path = join(temp, ...parts)
    mkdirSync(path, { recursive: true })
    return path
  }
  const wd = folder('work')
  const elsewhere = folder('elsewhere')
  const home = folder('codex-home')
  const agentDir = folder('pi agent')
  const marker = 'M-' + randomUUID()
  writeFileSync(join(wd, 'marker.txt'), marker)

  let plan: (body: Body, child: boolean) => Out[] | Promise<Out[]> = () => [{ text: '好' }]
  let inputTokens = 1
  let dropNextStream: 'fast' | 'afterWait' | undefined
  let failed: unknown
  let count = 0
  const api = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      if (req.url !== '/v1/responses' || req.method !== 'POST') return void res.writeHead(404).end()
      const raw = Buffer.concat(chunks)
      const body: Body = JSON.parse(
        (req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw).toString('utf8')
      )
      if (dropNextStream) {
        const drop = dropNextStream
        dropNextStream = undefined
        if (drop === 'afterWait') {
          const waiting = await until('等待模型响应', (s) =>
            s.sessions.some((row) => row.responseWait?.phase === 'waiting')
          )
          const state = waiting.sessions.find((row) => row.responseWait)?.responseWait
          assert.ok(state && state.elapsedSeconds >= 15 && state.attempt === undefined)
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_drop","status":"in_progress","output":[]}}\n\n'
        )
        return
      }
      const n = ++count
      const child = JSON.stringify(body.input).includes('"recipient":"/root/scout"')
      const items = (await plan(body, child)).map((out, i) => {
        const id = n + '_' + i
        if ('text' in out)
          return {
            type: 'message',
            role: 'assistant',
            phase: out.phase,
            id: 'msg_' + id,
            status: 'completed',
            content: [{ type: 'output_text', text: out.text, annotations: [] }]
          }
        const call = { call_id: 'call_' + id, status: 'completed' }
        if ('exec' in out)
          return {
            ...call,
            type: 'custom_tool_call',
            id: 'ctc_' + id,
            name: 'exec',
            namespace: 'functions',
            input: out.exec
          }
        return {
          ...call,
          type: 'function_call',
          id: 'fc_' + id,
          name: out.call,
          namespace: out.namespace ?? 'collaboration',
          arguments: JSON.stringify(out.args)
        }
      })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      let sequence_number = 0
      const send = (type: string, props: object) =>
        res.write(
          `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence_number++, ...props })}\n\n`
        )
      const response = {
        id: 'resp_' + n,
        object: 'response',
        created_at: 1,
        model: body.model,
        status: 'in_progress',
        output: []
      }
      send('response.created', { response })
      for (const [output_index, item] of items.entries()) {
        const empty = item.content
          ? { content: [] }
          : 'input' in item
            ? { input: '' }
            : { arguments: '' }
        send('response.output_item.added', {
          output_index,
          item: { ...item, status: 'in_progress', ...empty }
        })
        if (item.content)
          send('response.output_text.delta', {
            item_id: item.id,
            output_index,
            content_index: 0,
            delta: item.content[0].text
          })
        send('response.output_item.done', { output_index, item })
      }
      const usage = { input_tokens: inputTokens, output_tokens: 1, total_tokens: inputTokens + 1 }
      send('response.completed', {
        response: { ...response, status: 'completed', output: items, usage }
      })
      res.end()
    } catch (e) {
      failed ??= e
      res.writeHead(500).end()
    }
  })
  const endpoint = 'http://127.0.0.1:' + (await listen(api)) + '/v1'
  const probe = netServer()
  const port = await listen(probe)
  await new Promise<void>((done) => probe.close(() => done()))
  writeFileSync(
    join(home, 'config.toml'),
    [
      'model = "gpt-6.3-astra"',
      'model_auto_compact_token_limit = 90000',
      'model_provider = "test-here"',
      '[model_providers.test-here]',
      'name = "Local test only"',
      'base_url = "' + endpoint + '"',
      'env_key = "MOCK_ORCA_PROBE"',
      'wire_api = "responses"',
      'request_max_retries = 0',
      'stream_max_retries = 3'
    ].join('\n')
  )
  const env = {
    ...cleanEnv(process.env, true),
    HOME: temp,
    USERPROFILE: temp,
    APPDATA: temp,
    LOCALAPPDATA: temp,
    CODEX_HOME: home,
    MOCK_ORCA_PROBE: 'fake-for-selftest',
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost',
    PI_CODING_AGENT_DIR: agentDir
  }
  const threadsFile = join(temp, 'data', 'threads.json')
  const host = new Controller({ binary, lab: { env, endpoint } }, { ...services([]), threadsFile })
  const built = join(import.meta.dirname, '../dist/device-bridge/launchers', platformLauncher)
  const commands: Overrides = { codex: '', antigravity: '', cursor: '', pi: '' }
  const work = new Controller(
    { binary },
    {
      ...services([
        { id: 'work', name: '项目', path: wd },
        { id: 'elsewhere', name: '另一个项目', path: elsewhere }
      ]),
      nativeInstall: {
        directory: join(temp, 'launcher'),
        source: built,
        digest: createHash('sha256').update(readFileSync(built)).digest('hex')
      },
      commandSettings: () => ({
        read: async () => ({ ...commands }),
        write: async (agent, value) => {
          commands[agent] = value
        }
      })
    }
  )
  async function act(controller: Controller, action: Action) {
    const state = await controller.act(action)
    assert.equal(state.error, '', action.type + ' ' + state.error)
    return state
  }
  async function until(what: string, ready: (s: State) => boolean) {
    for (const end = Date.now() + 30000; Date.now() < end; await delay(40)) {
      if (failed) throw failed
      const state = work.snapshot()
      if (ready(state)) return state
    }
    const { client, native, error } = work.snapshot()
    throw Error([what, client.status, native.status, error, host.snapshot().error].join(' '))
  }
  const files = (dir: string, pattern: RegExp) =>
    existsSync(dir)
      ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => pattern.test(name))
      : []
  const rollouts = () => files(join(home, 'sessions'), /rollout.*\.jsonl/)
  const text = (body: Body) => JSON.stringify(body.input)

  try {
    await Promise.all([host.init(version), work.init(version)])
    await act(host, { type: 'startHost', address: '127.0.0.1', port, name: '中心', autoStart: false })
    const { invitation } = (await act(host, { type: 'invite' })).host
    await act(work, { type: 'pair', invitation, name: '工作机' })
    await until('等待配对', (s) => s.client.status === 'pending')
    const { id } = host.snapshot().host.pending[0]
    await act(host, { type: 'decide', id, accept: true })
    await act(host, { type: 'setAccess', id, agent: 'codex', models: '*' })
    await until('等待就绪', (s) => s.native.status === 'armed' && !s.client.configuring)
    const exe = commands.pi!.split('"')[1]

    // 一、选择 Ultra 条目，由模型分派子任务。子任务的命令在工作机执行，并逐条确认。
    const chat = piChat(exe, wd, env)
    let session = ''
    let ultraId = ''
    try {
      const names = (await chat.models()).map((m) => m.name)
      t.diagnostic('模型条目 ' + names.join('、'))
      const ultra = (await chat.models()).find((m) => m.name.endsWith('· Ultra'))
      assert.ok(ultra, '没有 Ultra 条目')
      ultraId = ultra.provider + '/' + ultra.id
      await chat.select(ultraId)
      const steps = { root: 0, child: 0 }
      let guided = false
      plan = (body, child) => {
        if (child) {
          if (++steps.child === 1)
            return [
              {
                exec:
                  process.platform === 'win32'
                    ? 'const r = await tools.exec_command({cmd: "Get-Content -LiteralPath .\\\\marker.txt"}); text(r.output)'
                    : 'const r = await tools.exec_command({cmd: "cat ./marker.txt"}); text(r.output)'
              }
            ]
          return [{ text: '子任务读到 ' + (text(body).includes(marker) ? marker : '空') }]
        }
        steps.root++
        guided ||= /proactive|delegat/i.test(text(body))
        if (steps.root === 1)
          return [
            { text: '开始检查。', phase: 'commentary' },
            {
              call: 'spawn_agent',
              args: { task_name: 'scout', message: 'read marker', fork_turns: 'none' }
            }
          ]
        if (!text(body).includes('子任务读到'))
          return [{ call: 'wait_agent', args: { timeout_ms: 20000 } }]
        return [
          { text: '检查完成。', phase: 'commentary' },
          { text: '汇总 ' + text(body).includes('子任务读到 ' + marker), phase: 'final_answer' }
        ]
      }
      const reply = chat.prompt('分派任务')
      let settled = false
      void reply.finally(() => (settled = true)).catch(() => {})
      let approvals = 0
      while (!settled) {
        const state = await until('子任务审批', (s) => settled || !!s.sessions[0]?.approval)
        const approval = state.sessions[0]?.approval
        if (!approval || settled) break
        assert.equal(approval.cwd, wd)
        assert.match(approval.command, /marker\.txt/)
        approvals++
        await chat.answerApproval()
        await until('审批已送达', (s) => !s.sessions.some((x) => x.approval?.id === approval.id))
      }
      const result = await reply
      assert.equal(result.error, '')
      assert.equal(result.text, '汇总 true')
      assert.equal(
        result.events
          .filter((e) => e.type === 'message_update')
          .map((e) => e.assistantMessageEvent.delta)
          .join(''),
        '开始检查。\n\n检查完成。\n\n汇总 true'
      )
      assert.ok(approvals > 0 && guided && steps.child === 2)
      const rosters = result.events
        .filter((e) => e.type === 'extension_ui_request' && e.statusKey === 'orca-subagents')
        .map((e) => JSON.parse(e.statusText))
      assert.equal(rosters[0].subagents[0].description, 'scout')
      assert.equal(rosters[0].subagents[0].state, 'working')
      assert.deepEqual(rosters.at(-1).subagents, [])
      assert.deepEqual(Object.values(rosters.at(-1).ended), ['completed'])
      t.diagnostic('Ultra 分派的子任务在工作机执行，确认 ' + approvals + ' 次，状态已显示并收起')

      // 二、大图由启动器缩小，附件内容由工作机读取。
      const png = noise(1700)
      assert.ok(png.length * 1.33 > 4.5 * 1024 * 1024)
      const attachments = folder('agent-session-attachments', randomUUID())
      writeFileSync(join(attachments, 'notes.txt'), '附件正文 ' + marker)
      let seen: string[] = []
      let attached = false
      plan = (body) => {
        const last = body.input.filter((item) => item.role === 'user').at(-1)!
        seen = last.content
          .filter((part: { type: string }) => part.type === 'input_image')
          .map((part: { image_url: string }) => part.image_url)
        attached = JSON.stringify(last).includes('附件正文 ' + marker)
        return [{ text: '看过了' }]
      }
      const viewed = await chat.prompt('看图 @"' + join(attachments, 'notes.txt') + '"', [
        { type: 'image', mimeType: 'image/png', data: png.toString('base64') }
      ])
      assert.equal(viewed.error, '')
      assert.equal(viewed.text, '看过了')
      assert.equal(seen.length, 1)
      assert.match(seen[0], /^data:image\/(jpeg|png);base64,/)
      assert.ok(seen[0].length < 4.6 * 1024 * 1024, '图片没有缩小')
      assert.ok(attached, '附件没有送达')
      t.diagnostic(
        `图片由 ${Math.round(png.length / 1024)} KB 缩小到 ${Math.round((seen[0].length * 0.75) / 1024)} KB，附件已送达`
      )
      session = (await chat.rpc('get_state')).data.sessionFile
    } finally {
      await chat.close()
    }
    assert.ok(session.startsWith(join(agentDir, 'sessions')))
    assert.equal(work.snapshot().client.chats, 1)
    await until('会话结束', (s) => !s.sessions.length)

    // 三、关闭后恢复。中心接着原来的 Codex 会话，不必重新发送早先的对话。
    const again = piChat(exe, wd, env, ['--session', session])
    try {
      const state = (await again.rpc('get_state')).data
      assert.equal(state.sessionFile, session)
      assert.match(state.model.name, /· Ultra$/)
      let resumed = false
      plan = (body) => {
        resumed = text(body).includes('分派任务') && text(body).includes('汇总 true')
        assert.ok(!text(body).includes('Earlier conversation in this chat'))
        return [{ text: '接着做' }]
      }
      const { entries, leafId } = (await again.rpc('get_entries')).data
      assert.ok(entries.length > 5)
      assert.equal((await again.prompt('继续')).text, '接着做')
      assert.ok(resumed, '中心没有恢复原来的会话')
      const next = (await again.rpc('get_entries', { since: leafId })).data.entries
      assert.equal(next.at(-1).message.content[0].text, '接着做')
      t.diagnostic('重新打开后，中心恢复了原来的 Codex 会话')

      // 同一轮连续执行三条命令。授权后不再询问，第二条随即能写项目外的文件，只读沙箱做不到。
      const outside = join(temp, 'outside.txt').replaceAll('\\', '/')
      const reads = (body: Body) => text(body).split(marker).length
      let step = 0
      let before = 0
      let after = 0
      plan = (body) => {
        if (!step) before = reads(body)
        after = reads(body)
        if (++step > 3) return [{ text: '三条都执行了' }]
        const win = process.platform === 'win32'
        const read = win
          ? 'Get-Content -LiteralPath .\\\\marker.txt -TotalCount ' + step
          : 'head -n ' + step + " './marker.txt'"
        const write = win
          ? "; Set-Content -LiteralPath '" + outside + "' -Value ok"
          : "; echo ok > '" + outside + "'"
        const cmd = read + (step === 2 ? write : '')
        return [{ exec: 'const r = await tools.exec_command({cmd: "' + cmd + '"}); text(r.output)' }]
      }
      const running = again.prompt('连续执行三条命令')
      await again.answerApproval(false, '本会话完全访问')
      const granted = await running
      if (failed) throw failed
      assert.equal(granted.text, '三条都执行了', granted.error)
      assert.equal(after - before, 3)
      assert.equal(readFileSync(outside, 'utf8').trim(), 'ok')
      assert.equal(
        granted.events.filter(
          (e) => e.type === 'extension_ui_request' && ['select', 'confirm'].includes(e.method)
        ).length,
        1
      )
      assert.equal(work.snapshot().sessions[0].fullAccess, false)
      assert.equal(work.snapshot().sessions[0].access, 'session')
      t.diagnostic('真实 Codex 同一轮执行三条命令，授权后只确认 1 次，并立即写入项目外的文件')
      await again.access('撤销本会话完全访问')

      // 在受限线程里先查实时权限，再通过读取命令的审批卡开启项目授权。
      // 仍在当轮时整篇替换短文件，再替换超过逐次预览限制的长原文。
      const editFile = join(wd, 'project-marker.txt')
      writeFileSync(editFile, 'first edit')
      const accessQuery = { exec: 'text(await tools.get_workstation_access({}))' }
      const change = (before: string, after: string) => ({
        exec:
          'text(await tools.propose_file_edit(' +
          JSON.stringify({ path: 'project-marker.txt', before, after }) +
          '))'
      })
      const longText = '文'.repeat(5000)
      let editing = 0
      plan = (body) => {
        const last = JSON.stringify(body.input.at(-1))
        switch (++editing) {
          case 1:
            assert.ok(text(body).includes('get_workstation_access'))
            assert.ok(text(body).includes('准备告知用户权限不足时'))
            return [accessQuery]
          case 2:
            assert.match(last, /工作机当前逐次审批/)
            return [
              {
                exec:
                  process.platform === 'win32'
                    ? 'text((await tools.exec_command({cmd: "Get-Content -LiteralPath project-marker.txt"})).output)'
                    : 'text((await tools.exec_command({cmd: "cat project-marker.txt"})).output)'
              }
            ]
          case 3:
            assert.match(last, /first edit/)
            return [accessQuery]
          case 4:
            assert.match(last, /工作机当前已获完全访问/)
            return [change('first edit', longText)]
          case 5:
            assert.equal(readFileSync(editFile, 'utf8'), longText)
            return [change(longText, 'done')]
          default:
            assert.equal(readFileSync(editFile, 'utf8'), 'done')
            return [{ text: '本轮已写入' }]
        }
      }
      const project = again.prompt('授权并编辑文件')
      await until('等待读取命令审批', (s) => !!s.sessions[0]?.approval)
      await again.answerApproval(false, '本项目完全访问')
      const edited = await project
      if (failed) throw failed
      assert.equal(edited.text, '本轮已写入', edited.error)
      assert.deepEqual(
        edited.events.filter((e) => ['select', 'confirm'].includes(e.method)).map((e) => e.method),
        ['select', 'confirm']
      )
      assert.equal(work.snapshot().sessions[0].fullAccess, false)
      assert.equal(work.snapshot().sessions[0].access, 'project')
      let patched = false
      plan = (body) => {
        assert.ok(text(body).includes('接着做'))
        assert.ok(!text(body).includes('bridge-permissions'))
        if (!patched) {
          patched = true
          const patch =
            '*** Begin Patch\n*** Update File: project-marker.txt\n@@\n-done\n+patched\n*** End Patch'
          return [{ exec: 'text(await tools.apply_patch(' + JSON.stringify(patch) + '))' }]
        }
        assert.equal(readFileSync(editFile, 'utf8').trim(), 'patched')
        return [{ text: '执行器已切换' }]
      }
      const elevated = await again.prompt('核对执行权限')
      if (failed) throw failed
      assert.equal(elevated.text, '执行器已切换', elevated.error)
      assert.equal(work.snapshot().sessions[0].fullAccess, true)
      await again.access('撤销本项目完全访问')
      plan = (body) => {
        assert.ok(text(body).includes('执行器已切换'))
        return [{ text: '回到逐次审批' }]
      }
      assert.equal((await again.prompt('再核对')).text, '回到逐次审批')
      if (failed) throw failed
      assert.equal(work.snapshot().sessions[0].fullAccess, false)
      t.diagnostic(
        '真实 Codex 实时查询权限，项目授权当轮整篇替换 5000 字，下一轮原生补丁写入，撤权后恢复审批'
      )
    } finally {
      await again.close()
    }

    // 四、换到另一个目录继续时另建会话，早先的对话随消息带上。
    const fork = piChat(exe, elsewhere, env, ['--fork', session])
    try {
      let context = false
      plan = (body) => {
        context = /Earlier conversation in this chat[^]*分派任务/.test(text(body))
        return [{ text: '在新目录继续' }]
      }
      assert.equal((await fork.prompt('换个目录')).text, '在新目录继续')
      assert.ok(context, '没有带上早先的对话')
      const { sessionFile } = (await fork.rpc('get_state')).data
      assert.notEqual(sessionFile, session)
      assert.equal(work.snapshot().client.chats, 2)

      // 五、清除本机记录和中心保存的会话，打开的窗口从空白继续。
      assert.ok(rollouts().length >= 2)
      await act(work, { type: 'clearHistory' })
      assert.deepEqual(files(join(agentDir, 'sessions'), /\.jsonl$/), [])
      assert.deepEqual(rollouts(), [])
      assert.deepEqual(JSON.parse(readFileSync(threadsFile, 'utf8')), [])
      plan = (body) => {
        assert.ok(!text(body).includes('分派任务'))
        return [{ text: '重新开始' }]
      }
      assert.equal((await fork.prompt('还在吗')).text, '重新开始')
      t.diagnostic('换目录继续、清除本机与中心记录均已验证')
    } finally {
      await fork.close()
    }

    // 六、在隔离的真实 Orca 里分派子任务，退出并重新启动后继续同一个聊天。
    if (process.env.ORCA_TEST_NATIVE === '1') {
      const { grantId } = work.snapshot().native
      assert.ok(grantId)
      await act(work, { type: 'setFullAccess', grantId, fullAccess: true })
      const { probeNativeHost } = await import('./' + 'native-host-probe.mjs')
      let resumed = false
      let asks = 0
      plan = (body, child) => {
        if (child) return [{ text: '子任务读到 ' + marker }]
        if (text(body).includes('命令行任务')) return [{ text: '命令行完成' }]
        if (text(body).includes('重启后继续')) {
          resumed = text(body).includes('汇总 true') && !text(body).includes('Earlier conversation')
          return [{ text: '重启后接着做' }]
        }
        if (++asks === 1)
          return [
            { call: 'spawn_agent', args: { task_name: 'scout', message: 'read', fork_turns: 'none' } }
          ]
        if (!text(body).includes('子任务读到'))
          return [{ call: 'wait_agent', args: { timeout_ms: 20000 } }]
        return [{ text: '汇总 true' }]
      }
      const { version: orca } = await probeNativeHost({
        command: commands.pi,
        cwd: wd,
        nativeModel: ultraId,
        effort: 'high',
        prompt: '在 Orca 里分派任务',
        expected: '汇总 true',
        reopen: { prompt: '重启后继续', expected: '重启后接着做' },
        beforeClose: async (
          history: { entries: { role?: string; text?: string }[] },
          { cli }: { cli: (...args: string[]) => Promise<any> }
        ) => {
          assert.deepEqual(
            history.entries.map((e) => e.text),
            ['在 Orca 里分派任务', 'Ran subagent scout', '汇总 true', '重启后继续', '重启后接着做']
          )
          const model = 'codex/gpt-6.3-astra:ultra'
          const { outcome } = await cli(
            ...['agent', 'launch', '--worktree', 'path:' + wd, '--surface', 'chat', '--agent', 'pi'],
            ...['--model', model, '--prompt', '命令行任务']
          )
          assert.equal(outcome.kind, 'structured')
          await until('命令行任务', (s) => s.sessions.length === 2 && s.sessions[1].status === 'ready')
          const { entries } = await cli('agent', 'read', outcome.sessionId)
          assert.equal(entries.at(-1).text, '命令行完成')
          assert.equal(work.snapshot().sessions[1].effort, 'ultra')
        }
      })
      assert.ok(resumed, '重启 Orca 后没有恢复原来的会话')
      t.diagnostic(
        '真实 Orca ' + orca + ' 显示了子任务，退出并重新启动后，同一个聊天恢复了原来的 Codex 会话'
      )
    }
    // 在保留原直连的同时再通过一台中心接入相同 Codex，核对两条路由和末端执行器。
    const relay = new Controller({ binary }, services([]))
    try {
      await relay.init(version)
      const socket = netServer()
      const relayPort = await listen(socket)
      await new Promise<void>((done) => socket.close(() => done()))
      await act(relay, {
        type: 'startHost',
        address: '127.0.0.1',
        port: relayPort,
        name: '中转站',
        autoStart: false
      })
      const upstream = (await act(host, { type: 'invite' })).host
      await act(relay, { type: 'pair', name: '中转站', invitation: upstream.invitation })
      await until('中转配对', () => relay.snapshot().client.status === 'pending')
      const intermediary = host.snapshot().host.pending[0].id
      await act(host, { type: 'decide', id: intermediary, accept: true })
      await act(host, { type: 'setRelay', id: intermediary, enabled: true })
      await act(host, { type: 'setAccess', id: intermediary, agent: 'codex', models: '*' })
      await until('找到中转模型', () => !!relay.snapshot().host.relayModels?.length)
      const allowed = relay.snapshot().host.relayModels!.find((m) => /astra/i.test(m.name))
      assert.ok(allowed)
      const invite = (await act(relay, { type: 'invite' })).host
      await act(work, { type: 'pair', name: '工作机', invitation: invite.invitation })
      await until('下游配对', (s) => s.client.status === 'pending')
      const downstream = relay.snapshot().host.pending[0].id
      await act(relay, { type: 'decide', id: downstream, accept: true })
      await act(relay, { type: 'setRelays', id: downstream, models: [allowed.id] })
      await until('下游目录', (s) => !!s.client.hasRelays && !s.client.configuring)
      const forwarded = piChat(exe, wd, env)
      try {
        const catalog = await forwarded.models()
        const direct = catalog.find((m) => m.name.startsWith('🔗 中心 ·') && m.name.endsWith('Astra'))
        const indirect = catalog.find(
          (m) => m.name.startsWith('🔗 中转站 ·') && m.name.endsWith('Astra')
        )
        assert.ok(direct && indirect && direct.id !== indirect.id)
        await forwarded.select(direct.provider + '/' + direct.id)
        plan = () => [{ text: '仅直连可见' }]
        assert.equal((await forwarded.prompt('直连测试')).text, '仅直连可见')
        await forwarded.select(indirect.provider + '/' + indirect.id)
        let first = true
        const addition = '同时报告标记是否存在'
        let nextSawSteer = false
        let waited = 0
        plan = (body) => {
          assert.ok(!text(body).includes('仅直连可见') && !text(body).includes('直连测试'))
          if (!first) {
            if (!waited) nextSawSteer = text(body).includes(addition)
            // Codex 在插话到达时会先交还控制权，尚未完成的 exec 留在原 cell。
            const output = body.input
              .slice()
              .reverse()
              .find((item) => /_call_output$/.test(item.type))?.output
            const cell = /Script running with cell ID (\d+)/.exec(String(output))
            if (cell && ++waited <= 3)
              return [
                {
                  call: 'wait',
                  namespace: 'functions',
                  args: { cell_id: cell[1], yield_time_ms: 10000 }
                }
              ]
            return [{ text: text(body).includes(marker) ? '已从末端读取' : '没有读到' }]
          }
          first = false
          const cmd =
            process.platform === 'win32' ? 'Get-Content -LiteralPath marker.txt' : 'cat ./marker.txt'
          return [
            {
              exec:
                'const r = await tools.exec_command({cmd: ' + JSON.stringify(cmd) + '}); text(r.output)'
            }
          ]
        }
        const reply = forwarded.prompt('经中转读取')
        let done = false,
          approvals = 0
        void reply.finally(() => (done = true)).catch(() => {})
        while (!done) {
          const state = await until(
            '中转审批',
            (s) => done || s.sessions.some((session) => !!session.approval)
          )
          const request = state.sessions.find((session) => !!session.approval)
          if (!request || done) break
          assert.equal(request.center, '中转站')
          assert.equal(request.fullAccess, false)
          assert.equal(relay.snapshot().sessions.length, 0)
          assert.equal(request.approval!.cwd, wd)
          assert.match(request.approval!.command, /marker\.txt/)
          assert.ok(++approvals <= 2)
          if (approvals === 1) {
            const ack = await forwarded.rpc('prompt', { message: addition, streamingBehavior: 'steer' })
            assert.equal(ack.success, true)
            for (let i = 0; i < 100 && (await forwarded.rpc('get_state')).data.pendingMessageCount; i++)
              await delay(20)
            assert.equal(
              (await forwarded.rpc('get_state')).data.pendingMessageCount,
              0,
              '审批期间未交付插话'
            )
          }
          await forwarded.answerApproval(true)
          await until(
            '中转审批已送达',
            (s) => !s.sessions.some((x) => x.approval?.id === request.approval!.id)
          )
        }
        assert.ok(approvals > 0)
        assert.equal((await reply).text, '已从末端读取')
        assert.equal(nextSawSteer, true, '工具返回后的模型请求缺少插话')
        assert.equal((await reply).events.filter((e) => e.type === 'turn_end').length, 1)
        assert.equal(
          (await reply).events.filter((e) => e.type === 'message_end' && e.message.content === addition)
            .length,
          1
        )
        t.diagnostic('真实 Codex 在审批期间收到中转插话，工具返回后的同轮请求含补充要求')
        t.diagnostic('真实 Codex 同窗直连和中转切换通过，未夹带原对话，命令由末端审批并执行')

        // 在首段文字前关闭响应流。由真实 CLI 重试，桥只同步状态，不重发消息。
        dropNextStream = 'fast'
        plan = () => [{ text: '快速恢复' }]
        const quick = await forwarded.prompt('短暂断流后继续')
        if (failed) throw failed
        assert.equal(quick.text, '快速恢复')
        assert.ok(!quick.events.some((e) => e.type.startsWith('auto_retry_')))
        assert.equal(quick.events.filter((e) => e.type === 'turn_end').length, 1)
        t.diagnostic('真实 Codex 短暂断流恢复，Pi 未闪现重试活动')

        dropNextStream = 'afterWait'
        plan = async () => {
          const current = await until('重试状态', (s) =>
            s.sessions.some((row) => row.responseWait?.phase === 'retrying' && row.responseWait.attempt)
          )
          const session = current.sessions.find((row) => row.responseWait)!
          assert.equal(session.center, '中转站')
          assert.equal(session.responseWait?.attempt, 1)
          assert.equal(session.responseWait?.maxAttempts, 3)
          assert.ok(session.responseWait.elapsedSeconds >= 15)
          return [{ text: '已恢复' }]
        }
        const retried = await forwarded.prompt('断流后继续')
        if (failed) throw failed
        assert.equal(retried.text, '已恢复')
        assert.deepEqual(
          retried.events.filter((e) => e.type.startsWith('auto_retry_')).map((e) => e.type),
          ['auto_retry_start', 'auto_retry_end']
        )
        assert.ok(!work.snapshot().sessions.some((row) => row.responseWait))
        t.diagnostic('真实 Codex 响应流重试通过中转同步到工作机和 Pi，恢复后清除')

        // 只提高回环响应中的用量，交给真实 Codex 决定何时发起压缩。
        inputTokens = 130000
        plan = () => [{ text: '已准备' }]
        assert.equal((await forwarded.prompt('准备长对话')).text, '已准备')
        inputTokens = 1
        let summarized = false
        plan = async (body) => {
          if (summarized) {
            assert.ok(text(body).includes('压缩后继续'))
            return [{ text: '继续完成' }]
          }
          assert.ok(!text(body).includes('压缩后继续'))
          const current = await until('压缩状态', (s) => s.sessions.some((row) => !!row.compaction))
          const session = current.sessions.find((row) => !!row.compaction)!
          assert.equal(session.center, '中转站')
          assert.equal(session.compaction?.timeoutSeconds, undefined)
          assert.equal((await forwarded.rpc('get_state')).data.isCompacting, true)
          summarized = true
          return [{ text: '模拟摘要' }]
        }
        const resumed = await forwarded.prompt('压缩后继续')
        if (failed) throw failed
        assert.ok(summarized)
        assert.equal(resumed.text, '继续完成')
        assert.deepEqual(
          resumed.events.filter((e) => e.type.startsWith('compaction_')).map((e) => e.type),
          ['compaction_start', 'compaction_end']
        )
        assert.equal((await forwarded.rpc('get_state')).data.isCompacting, false)
        assert.ok(!work.snapshot().sessions.some((row) => row.compaction))
        t.diagnostic('真实 Codex 自动压缩通过中转同步到工作机和 Pi，压缩结束继续原轮次')
      } finally {
        await forwarded.close()
      }
    } finally {
      await relay.shutdown()
    }
    if (failed) throw failed
  } finally {
    await Promise.all([work.shutdown(), host.shutdown()])
    api.closeAllConnections()
    api.close()
    await delay(1900)
    rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  }
})
