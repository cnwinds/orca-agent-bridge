import assert from 'node:assert/strict'
import { z } from 'zod'
import { test } from 'node:test'
import { randomUUID, createHash } from 'node:crypto'
import { platformLauncher } from '../src/native/install.ts'
import { checkInterruption, checkLauncher, launcher } from './native-launcher.ts'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as netServer, type Server } from 'node:net'
import { zstdDecompressSync } from 'node:zlib'
import { setTimeout as delay } from 'node:timers/promises'
import { Controller, type Services } from '../src/core/controller.ts'
import { cleanEnv, probeBinary, probeCodex } from '../src/core/platform.ts'
import type { State, Action } from '../src/protocol.ts'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('没有可用回环端口')
  return addr.port
}
function services(focus: Services['focus']): Services {
  const store = new Map<string, string>()
  return {
    focus,
    getPrefs: async () => ({}),
    save: async () => {},
    notify: () => {},
    secrets: {
      get: async (k) => store.get(k) ?? null,
      set: async (k, v) => {
        store.set(k, v)
      },
      delete: async (k) => {
        store.delete(k)
      }
    }
  }
}
async function action(c: Controller, a: Action) {
  const result = await c.act(a)
  assert.ok(z.json().safeParse(result).success, a.type + ' · bridge.act answered with a non-JSON value')
  assert.equal(result.error, '', a.type + ' ' + result.error)
  return result
}

test(
  '真实 Codex 双进程 + 回环模拟模型：工作区读文件、拒绝与批准修改、切换目录、撤销',
  { timeout: 180000 },
  async (t) => {
    const { binary, version } = process.env.ORCA_TEST_EXPECT_BIN
      ? await probeBinary(
          join(process.env.ORCA_TEST_EXPECT_BIN, process.platform === 'win32' ? 'codex.exe' : 'codex')
        )
      : await probeCodex()
    if (process.env.ORCA_TEST_EXPECT_BIN) assert.equal(dirname(binary), process.env.ORCA_TEST_EXPECT_BIN)
    t.diagnostic(version)
    const temp = realpathSync.native(mkdtempSync(join(process.cwd(), 'tmp-selftest-')))
    const wd = join(temp, 'local-project'),
      home = join(temp, 'codex-home')
    mkdirSync(home)
    mkdirSync(wd)
    const marker = randomUUID()
    const projectRules = randomUUID(),
      outsideRules = randomUUID()
    writeFileSync(join(wd, 'AGENTS.md'), '项目自检标记 ' + projectRules)
    writeFileSync(join(temp, 'AGENTS.md'), '其他目录标记 ' + outsideRules)
    writeFileSync(join(wd, 'probe-local.txt'), marker)
    const note = join(wd, 'note.txt')
    writeFileSync(note, '一段原文。\n')
    let i = 0,
      op = 'read',
      markerSeen = false,
      projectSeen = false
    const netMarker = randomUUID()
    let netSeen = false,
      githubSeen = false,
      networkHits = 0
    let nextTool = true
    let failed = ''
    const savedModel = 'gpt-6.3-astra'
    let expectedModel = 'orca-probe'
    let expectedEffort = ''
    const api = createServer(async (req, res) => {
      try {
        if (req.url === '/network-check' && req.method === 'GET') {
          networkHits++
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end(netMarker)
          return
        }
        if (req.url != '/v1/responses' || req.method !== 'POST') {
          res.writeHead(404)
          res.end()
          return
        }
        assert.ok(req.headers.authorization === 'Bearer fake-for-selftest')
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk)
        const raw = Buffer.concat(chunks)
        const body = (
          req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw
        ).toString('utf8')
        const data = JSON.parse(body)
        assert.equal(data.model, expectedModel)
        if (op === 'native' && expectedEffort) assert.equal(data.reasoning?.effort, expectedEffort)
        i++
        if (body.includes(marker)) markerSeen = true
        if (body.includes(netMarker)) netSeen = true
        if (
          op === 'github' &&
          data.input.some(
            (entry: { type: string; output?: unknown }) =>
              entry.type === 'function_call_output' &&
              typeof entry.output === 'string' &&
              /"full_name"\s*:\s*"stablyai\/orca"/.test(entry.output)
          )
        )
          githubSeen = true
        if (body.includes(projectRules)) projectSeen = true
        assert.ok(!body.includes(outsideRules), '读取了选定工作区外的说明')
        const tools = data.tools.map((x: { name: string }) => x.name)
        if (op === 'patch')
          assert.ok(
            data.tools.some(
              (tool: { name: string; type: string }) =>
                tool.name === 'apply_patch' && tool.type === 'custom'
            )
          )
        const text = op === 'native' && markerSeen ? '原生回传 ' + marker + ' 序号 ' + i : '模拟回复' + i
        const full = ['net', 'write', 'github', 'patch', 'native'].includes(op)
        const read = op === 'read' || full
        if (full) assert.ok(!tools.includes('propose_file_edit'))
        const name = read
          ? ['exec_command', 'shell_command', 'shell'].find((x) => tools.includes(x))
          : 'propose_file_edit'
        assert.ok(tools.includes(name), '缺少工具 ' + name)
        const curl = process.platform === 'win32' ? 'curl.exe' : 'curl'
        const cmd =
          op === 'net'
            ? curl + ' -q -fsS --max-time 6 ' + endpoint.replace('/v1', '/network-check')
            : op === 'github'
              ? curl +
                ' -q -fsS -A orca-device-bridge-test --max-time 15 https://api.github.com/repos/stablyai/orca'
              : op === 'write'
                ? process.platform === 'win32'
                  ? "Set-Content -LiteralPath .\\trusted-write.txt -Value 'test-write' -Encoding ASCII"
                  : "printf 'test-write' > trusted-write.txt"
                : process.platform === 'win32'
                  ? 'Get-Content -LiteralPath .\\probe-local.txt'
                  : 'cat ./probe-local.txt'
        const args = read
          ? name === 'exec_command'
            ? { cmd }
            : name === 'shell_command'
              ? { command: cmd }
              : {
                  command:
                    process.platform === 'win32'
                      ? ['powershell.exe', '-NoProfile', '-Command', cmd]
                      : ['sh', '-c', cmd]
                }
          : {
              path: 'note.txt',
              before: op === 'switch' ? '新值' : '原文',
              after: op === 'switch' ? '错误写入' : '新值'
            }
        const patch = '*** Begin Patch\n*** Add File: patches/by-model.txt\n+native-patch\n*** End Patch'
        const item =
          nextTool && op === 'patch'
            ? {
                type: 'custom_tool_call',
                id: 'ctc_' + i,
                call_id: 'call_' + i,
                name: 'apply_patch',
                input: patch,
                status: 'completed'
              }
            : nextTool
              ? {
                  type: 'function_call',
                  id: 'fc_' + i,
                  call_id: 'call_' + i,
                  name,
                  arguments: JSON.stringify(args),
                  status: 'completed'
                }
              : {
                  type: 'message',
                  role: 'assistant',
                  id: 'msg_' + i,
                  status: 'completed',
                  content: [{ type: 'output_text', text, annotations: [] }]
                }
        nextTool = false
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        let seq = 0
        function send(type: string, props: object) {
          res.write(
            'event: ' +
              type +
              '\ndata: ' +
              JSON.stringify({ type, sequence_number: seq++, ...props }) +
              '\n\n'
          )
        }
        const response = {
          id: 'resp_mock' + i,
          object: 'response',
          created_at: Math.floor(Date.now() / 1000),
          model: data.model,
          status: 'in_progress',
          output: []
        }
        send('response.created', { response })
        send('response.output_item.added', {
          output_index: 0,
          item: {
            ...item,
            status: 'in_progress',
            ...(item.type === 'message'
              ? { content: [] }
              : item.type === 'custom_tool_call'
                ? { input: '' }
                : { arguments: '' })
          }
        })
        if (item.type === 'message')
          send('response.output_text.delta', {
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta: text
          })
        send('response.output_item.done', { output_index: 0, item })
        send('response.completed', {
          response: {
            ...response,
            status: 'completed',
            output: [item],
            usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 }
          }
        })
        res.end()
      } catch (e) {
        failed = String(e)
        res.writeHead(500)
        res.end()
      }
    })
    const endpoint = 'http://127.0.0.1:' + (await listen(api)) + '/v1'
    const probe = netServer()
    const port = await listen(probe)
    await new Promise<void>((r) => probe.close(() => r()))
    // 离线模型也要声明原生补丁能力，否则 Codex 只会暴露命令工具。
    const catalog = join(home, 'catalog.json')
    writeFileSync(
      catalog,
      JSON.stringify({
        models: ['orca-probe', savedModel].map((slug) => ({
          slug,
          display_name: 'Offline test ' + slug,
          description: 'mock',
          default_reasoning_level: 'medium',
          supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'].map((effort) => ({
            effort,
            description: effort
          })),
          shell_type: 'unified_exec',
          visibility: 'list',
          minimal_client_version: [0, 1, 0],
          supported_in_api: true,
          priority: 1,
          upgrade: null,
          model_messages: {
            instructions_template: 'test',
            approvals: null,
            auto_review: null,
            permissions: null
          },
          support_verbosity: false,
          default_verbosity: null,
          apply_patch_tool_type: 'freeform',
          truncation_policy: { mode: 'bytes', limit: 10000 },
          supports_image_detail_original: false,
          context_window: 272000,
          max_context_window: 272000,
          experimental_supported_tools: []
        }))
      })
    )
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model = "orca-probe"',
        'model_catalog_json = ' + JSON.stringify(catalog),
        'model_provider = "test-here"',
        '[model_providers.test-here]',
        'name = "Local test only"',
        'base_url = "' + endpoint + '"',
        'env_key = "MOCK_ORCA_PROBE"',
        'wire_api = "responses"',
        'request_max_retries = 0',
        'stream_max_retries = 0',
        ''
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
      NO_PROXY: '127.0.0.1,localhost'
    }
    // 兼容性验收使用从同一仓库历史版本检出的中心源码。
    const centerVersion =
      process.env.ORCA_TEST_CENTER_041 === '1'
        ? '0.4.1'
        : process.env.ORCA_TEST_CENTER_040 === '1'
          ? '0.4.0'
          : process.env.ORCA_TEST_CENTER_030 === '1'
            ? '0.3.0'
            : undefined
    const Center = centerVersion
      ? ((await import(`../.orca/center-${centerVersion.replaceAll('.', '')}/src/core/controller.ts`))
          .Controller as typeof Controller)
      : Controller
    if (centerVersion) t.diagnostic(`兼容性测试使用 ${centerVersion} 中心控制器`)
    const host = new Center(
      { binary, lab: { env, endpoint } },
      services(async () => null)
    )
    let dir = wd
    const backend = services(async () => ({ id: 'project', name: '本机目录', path: dir }))
    const built = join(import.meta.dirname, '../dist/device-bridge/launchers', platformLauncher)
    const launcherDir = join(temp, '私有 启动器')
    backend.nativeInstall = {
      directory: launcherDir,
      source: built,
      digest: createHash('sha256').update(readFileSync(built)).digest('hex')
    }
    const work = new Controller({ binary }, backend)
    const wait = async (what: string, check: (s: State) => boolean) => {
      const end = Date.now() + 18000
      for (;;) {
        const s = work.snapshot()
        if (failed) assert.fail(failed)
        if (check(s)) return s
        if (s.error || host.snapshot().error || Date.now() > end)
          assert.fail(
            [
              what,
              s.client.status,
              s.chat.status,
              s.error,
              host.snapshot().error,
              s.native.status,
              '请求数 ' + i
            ].join(' ')
          )
        await delay(40)
      }
    }
    try {
      await Promise.all([host.init(version), work.init(version)])
      if (!centerVersion) {
        const settings = host.snapshot().host.usage.settings
        await action(host, { type: 'setUsage', settings: { ...settings, mode: 'observe' } })
      }
      await action(host, {
        type: 'startHost',
        address: '127.0.0.1',
        port,
        name: '测试中心',
        autoStart: false
      })
      const { invitation } = (await action(host, { type: 'invite' })).host
      await action(work, { type: 'pair', invitation, name: '测试工作机' })
      const code = (await wait('等待配对', (s) => s.client.status === 'pending')).client.code
      const pending = host.snapshot().host.pending[0]
      assert.equal(pending.code, code)
      await action(host, { type: 'decide', id: pending.id, accept: true })
      await wait('等待上线', (s) => s.client.status === 'online')
      const command = (await action(work, { type: 'prepareNative' })).native.command
      const arm = {
        type: 'armNative' as const,
        workspaceId: 'project',
        workspacePath: wd,
        model: '',
        fullAccess: true,
        host: '测试中心'
      }
      if (centerVersion) {
        const rejected = await work.act({ ...arm, fullAccess: false })
        assert.match(rejected.error, /设备权限|设备授权/)
        assert.equal(rejected.chat.status, 'idle')
        assert.equal(rejected.native.status, 'idle')
        assert.equal(rejected.client.agents, undefined)
        t.diagnostic('旧中心未声明设备权限，工作机仅连接，未发起会话')
        return
      }
      assert.deepEqual(host.snapshot().host.devices[0].access, {})
      await action(host, { type: 'setAccess', id: pending.id, agent: 'codex', models: '*' })
      await wait('等待中心授权', (s) => !!s.client.agents?.includes('codex'))
      assert.ok((await work.act({ ...arm, workspacePath: temp, fullAccess: false })).error)

      // 用真实启动器收发原生请求。会话文字、回显和工具输出只从原生协议检查。
      const openWindow = async (fullAccess: boolean) => {
        await action(work, { ...arm, fullAccess })
        const cli = launcher(command.split('"')[1], wd, env)
        const approvalPolicy = fullAccess ? 'never' : 'on-request'
        let threadId: string
        let last = ''
        const start = async (model = expectedModel) => {
          assert.match(await cli.init(), /orca-device-bridge/)
          const reply = await cli.rpc('thread/start', {
            cwd: wd,
            model,
            approvalPolicy,
            sandbox: fullAccess ? 'danger-full-access' : 'read-only'
          })
          const id = reply.result?.thread?.id
          assert.ok(id, JSON.stringify(reply.error))
          threadId = id
          const s = await wait('原生会话就绪', (s) => s.chat.status === 'ready')
          assert.equal(s.chat.fullAccess, fullAccess)
          assert.equal(s.chat.model, model)
          return s.chat
        }
        const request = (text: string) =>
          cli.rpc('turn/start', {
            threadId,
            input: [{ type: 'text', text }],
            approvalPolicy,
            sandboxPolicy: { type: fullAccess ? 'dangerFullAccess' : 'readOnly' }
          })
        const submit = async (text: string) => {
          last = text
          const reply = await request(text)
          assert.ok(reply.result?.turn?.id, JSON.stringify(reply.error))
        }
        const finish = async () => {
          const state = await wait(
            '等待原生会话结果',
            (s) => s.chat.status === 'ready' || !!s.chat.approval
          )
          assert.equal(state.chat.approval, null)
          assert.equal('messages' in state.chat, false)
          const messages: unknown[] = []
          const replies: string[] = []
          const traces: string[] = []
          for (;;) {
            const frame = await cli.wait(
              (e) => e.method === 'item/completed' || e.method === 'turn/completed'
            )
            if (frame.method === 'turn/completed') {
              assert.equal(frame.params?.turn?.status, 'completed')
              break
            }
            const item = frame.params?.item
            assert.ok(item)
            if (item.type === 'userMessage') messages.push('content' in item && item.content)
            if (item.type === 'agentMessage') {
              assert.ok('text' in item && typeof item.text === 'string')
              if ('phase' in item && item.phase === 'final_answer') replies.push(item.text)
              else traces.push(item.text)
            }
          }
          assert.deepEqual(messages, [[{ type: 'text', text: last }]])
          assert.deepEqual(replies, ['模拟回复' + i])
          return traces
        }
        return { start, submit, finish, request, close: cli.close }
      }

      const ask = await openWindow(false)
      try {
        await ask.start()
        await ask.submit('先拒绝一次读取')
        const denied = (
          await wait('等待命令审批', (s) => !!s.chat.approval || s.chat.status === 'ready')
        ).chat.approval
        assert.ok(denied)
        await action(work, { type: 'approve', id: denied.id, accept: false })
        await ask.finish()
        assert.equal(markerSeen, false)
        assert.ok(projectSeen, '没有收到工作区的 AGENTS.md')
        nextTool = true
        await ask.submit('在本机读取验证文件')
        let approvals = 0
        for (;;) {
          const status = await wait('命令审批', (s) => !!s.chat.approval || s.chat.status === 'ready')
          const approval = status.chat.approval
          if (!approval) break
          assert.equal(approval.cwd, wd)
          assert.match(approval.command, /probe-local\.txt/)
          assert.ok(++approvals <= 2)
          await action(work, { type: 'approve', id: approval.id, accept: true })
        }
        assert.ok(approvals > 0)
        await ask.finish()
        assert.ok(markerSeen)
        if (!centerVersion) {
          const row = host.snapshot().host.devices[0].usage!
          assert.equal(row.today.turns, 2)
          assert.equal(row.today.blocked, 0)
          assert.equal(row.today.models[0].agent, 'codex')
          assert.ok(!JSON.stringify(row).includes(marker))
          t.diagnostic('仅统计时两条消息各计一轮，拒绝和批准命令不重复计量，不记录工作机标记。')
        }
        t.diagnostic('随机标记已从工作机回传，命令审批次数 ' + approvals)
        for (op of ['reject', 'accept', 'switch']) {
          nextTool = true
          await ask.submit('修改文本 ' + op)
          const s = await wait('等待文件审批', (s) => !!s.chat.approval || s.chat.status === 'ready')
          const edit = s.chat.approval
          assert.equal(edit?.kind, 'edit')
          assert.ok(edit)
          assert.match(edit.command, /note\.txt/)
          if (op === 'switch') {
            dir = temp
            const stale = await work.act({ type: 'approve', id: edit.id, accept: true })
            assert.ok(stale.error)
            assert.equal(stale.chat.status, 'idle')
            assert.equal(stale.native.status, 'idle')
          } else {
            assert.equal(readFileSync(note, 'utf8'), '一段原文。\n')
            await action(work, { type: 'approve', id: edit.id, accept: op === 'accept' })
            await ask.finish()
          }
          assert.equal(readFileSync(note, 'utf8'), op === 'reject' ? '一段原文。\n' : '一段新值。\n')
        }
      } finally {
        await ask.close()
      }
      dir = wd
      assert.ok((await work.act({ ...arm, host: '其他中心' })).error)
      assert.ok((await work.act({ ...arm, host: '' })).error)
      const full = await openWindow(true)
      try {
        const source = process.env.ORCA_TEST_SOURCE
        let submit = full.submit
        if (source) {
          const { openNativeLab } = await import('./orca-native-lab.ts')
          submit = await openNativeLab(source, { cwd: wd, start: full.start, send: full.submit })
        } else await full.start()
        for (op of [
          'net',
          'write',
          ...(process.env.ORCA_TEST_GITHUB === '1' ? ['github'] : []),
          'patch'
        ]) {
          nextTool = true
          await submit('测试 ' + op)
          const traces = await full.finish()
          if (op === 'net') assert.ok(networkHits === 1 && netSeen)
          if (op === 'write')
            assert.equal(readFileSync(join(wd, 'trusted-write.txt'), 'utf8').trim(), 'test-write')
          if (op === 'patch') {
            assert.ok(
              traces.some((text) => text.includes('fs/writeFile')),
              JSON.stringify(traces)
            )
            assert.equal(
              readFileSync(join(wd, 'patches', 'by-model.txt'), 'utf8').trim(),
              'native-patch'
            )
          }
          if (op === 'github') assert.ok(githubSeen)
        }
        if (source) t.diagnostic('Orca 原生建会话与发消息函数经启动器驱动测试。未启动桌面 UI。')
        t.diagnostic(
          '完全访问同一会话免逐次审批，已验证联网、命令写文件、内置补丁' +
            (githubSeen ? '、GitHub 公开仓库 GET' : '')
        )
        const before = i
        const pendingSend = full.request('已撤销，不应发出').catch(() => null)
        await action(work, { type: 'stopChat' })
        assert.equal(work.snapshot().chat.fullAccess, false)
        const stopped = await pendingSend
        assert.ok(!stopped || stopped.error)
        assert.equal(i, before)
      } finally {
        await full.close()
      }
      const changedWindow = await openWindow(true)
      try {
        await changedWindow.start()
        await work.workspaceChanged('project')
        assert.equal(work.snapshot().chat.fullAccess, true)
        const changed = work.workspaceChanged('different-id')
        assert.equal(work.snapshot().chat.status, 'idle')
        await changed
        assert.equal(work.snapshot().chat.fullAccess, false)
      } finally {
        await changedWindow.close()
      }
      assert.ok((await work.act({ ...arm, host: '错误中心' })).error)
      assert.equal((await action(work, arm)).native.status, 'armed')
      assert.ok((await work.act(arm)).error)
      await action(work, { type: 'stopChat' })
      assert.equal(work.snapshot().native.status, 'idle')
      await action(work, arm)
      await work.workspaceChanged('other')
      assert.equal(work.snapshot().native.blocked, wd)
      assert.equal(work.snapshot().native.status, 'idle')
      assert.deepEqual(JSON.parse(readFileSync(join(launcherDir, 'route.json'), 'utf8')), {
        workspace: wd,
        expires: 0
      })
      await checkLauncher(command, wd, temp, env, work)
      await action(work, { type: 'restoreNativeLocal' })
      assert.equal(work.snapshot().native.blocked, undefined)
      op = 'read'
      nextTool = true
      await action(work, { ...arm, fullAccess: false })
      await checkInterruption(command, wd, env, work)
      t.diagnostic('真实启动器已验证本机分流、失效保护、权限不符、重复连接、逐次审批和原生中断')
      {
        // 真实启动器和双 Codex 进程，在同一线程改变模型和推理强度。HTTP 模拟服务逐请求核对两项。
        const armed = await action(work, { ...arm, remember: 'project' })
        assert.equal(armed.native.status, 'armed')
        assert.equal(armed.native.automatic, true)
        const cli = launcher(command.split('"')[1], wd, env)
        try {
          await cli.init()
          const session = await cli.rpc('thread/start', {
            cwd: wd,
            model: savedModel,
            approvalPolicy: 'never',
            sandbox: 'danger-full-access'
          })
          const threadId = session.result?.thread?.id
          assert.ok(threadId)
          op = 'native'
          nextTool = true
          markerSeen = false
          for (const [model, effort] of [
            [savedModel, 'low'],
            ['orca-probe', 'high'],
            [savedModel, 'xhigh']
          ]) {
            expectedModel = model
            expectedEffort = effort
            const submitted = await cli.rpc('turn/start', {
              threadId,
              model,
              effort,
              input: [{ type: 'text', text: '验证模型和推理强度' }],
              approvalPolicy: 'never',
              sandboxPolicy: { type: 'dangerFullAccess' }
            })
            assert.ok(submitted.result?.turn?.id, JSON.stringify(submitted.error))
            const result = await cli.wait((x) => x.method === 'turn/completed')
            assert.equal(failed, '')
            assert.equal(result.params?.turn?.status, 'completed')
            assert.equal(work.snapshot().chat.model, model)
            assert.equal(work.snapshot().native.effort, effort)
          }
          assert.ok(markerSeen)
          const start = (
            await cli.wait(
              (f) => f.method === 'item/started' && f.params?.item?.type === 'commandExecution'
            )
          ).params?.item
          const done = (
            await cli.wait(
              (f) => f.method === 'item/completed' && f.params?.item?.type === 'commandExecution'
            )
          ).params?.item
          assert.equal(start?.id, done?.id)
          assert.equal(done?.exitCode, 0)
          assert.ok(done?.aggregatedOutput?.includes(marker))
          const next = launcher(command.split('"')[1], wd, env)
          try {
            await next.init()
            const params = {
              cwd: wd,
              model: savedModel,
              approvalPolicy: 'never',
              sandbox: 'danger-full-access'
            }
            const b = (await next.rpc('thread/start', params)).result?.thread?.id
            assert.ok(b && b !== threadId)
            assert.equal(work.snapshot().native.status, 'active')
            assert.equal((await next.rpc('thread/unsubscribe', { threadId: b })).error, undefined)
            await wait('结束后自动等待新窗口', (s) => s.native.status === 'armed')
            const third = launcher(command.split('"')[1], wd, env)
            try {
              await third.init()
              const c = (await third.rpc('thread/start', params)).result?.thread?.id
              assert.ok(c && c !== b)
              await action(work, { type: 'stopChat' })
              assert.equal(work.snapshot().remembered.count, 0)
              assert.equal(work.snapshot().native.status, 'idle')
            } finally {
              await third.close()
            }
          } finally {
            await next.close()
          }
          t.diagnostic(
            '仅授权一次，三个真实启动器依次创建独立窗口，空闲接替、正常结束后再次接入和主动关闭均通过。'
          )
          t.diagnostic(
            '同一原生线程跨模型、跨强度三轮，已在模拟服务逐条验证。可展开命令包含输出与退出码。'
          )
        } finally {
          await cli.close()
        }
        expectedModel = 'orca-probe'
        expectedEffort = ''
      }
      if (process.env.ORCA_TEST_NATIVE === '1') {
        for (const nativeModel of [savedModel, '']) {
          expectedModel = nativeModel || 'orca-probe'
          expectedEffort = nativeModel ? 'xhigh' : 'medium'
          op = 'native'
          markerSeen = false
          nextTool = true
          await action(work, { ...arm, providers: ['codex'] })
          const { probeNativeHost } = await import('./' + 'native-host-probe.mjs')
          const index = i
          const prompt = '在工作机读取随机标记'
          const second = '再次报告同一会话的标记'
          const { version: orcaVersion } = await probeNativeHost({
            command,
            cwd: wd,
            nativeModel,
            prompt,
            expected: '原生回传 ' + marker + ' 序号 ' + (index + 2),
            followup: { prompt: second, expected: '原生回传 ' + marker + ' 序号 ' + (index + 3) },
            beforeClose: async (history: {
              entries: { kind: string; name?: string; state?: string; role?: string; text?: string }[]
            }) => {
              assert.deepEqual(
                history.entries.filter((e) => e.kind === 'tool').map((e) => [e.name, e.state]),
                [['shell', 'completed']]
              )
              assert.doesNotMatch(
                JSON.stringify(history.entries),
                /设备桥 · (执行命令|命令已完成|命令执行失败)/
              )
              assert.ok(markerSeen)
              const s = work.snapshot()
              assert.equal(s.native.status, 'active')
              assert.equal(s.chat.model, expectedModel)
              assert.equal(s.chat.fullAccess, true)
              assert.equal(s.chat.approval, null)
              assert.deepEqual(
                history.entries.filter((m) => m.role === 'user').map((m) => m.text),
                [prompt, second]
              )
              assert.equal('messages' in s.chat, false)
              await action(work, { type: 'stopChat' })
              assert.equal(work.snapshot().chat.status, 'idle')
            }
          })
          t.diagnostic(
            '真实 Orca ' +
              orcaVersion +
              ' 未登录时读取模型目录并用 ' +
              expectedModel +
              ' 启动原生 Chat，已核对实际模型、随机标记、连续两轮与撤销'
          )
        }
      }
      op = 'switch'
      expectedModel = 'orca-probe'
      const revoked = await openWindow(false)
      try {
        await revoked.start()
        nextTool = true
        await revoked.submit('提出修改后撤销本机')
        const pendingEdit = (
          await wait('等待撤销时的审批', (s) => !!s.chat.approval || s.chat.status === 'ready')
        ).chat.approval
        assert.equal(pendingEdit?.kind, 'edit')
        assert.ok(pendingEdit)
        await action(host, { type: 'revoke', id: host.snapshot().host.devices[0].id })
        await wait('撤销设备', (s) => s.client.status === 'offline')
        assert.equal(work.snapshot().chat.status, 'idle')
        assert.equal(work.snapshot().native.status, 'idle')
        assert.ok((await work.act({ type: 'approve', id: pendingEdit.id, accept: true })).error)
        assert.equal(readFileSync(note, 'utf8'), '一段新值。\n')
        assert.equal(host.snapshot().host.devices.length, 0)
      } finally {
        await revoked.close()
      }
      t.diagnostic('项目说明、拒绝命令、拒绝与批准编辑、切换工作区和中心撤销时使旧审批失效均已验证')
    } finally {
      await Promise.all([work.shutdown(), host.shutdown()])
      api.closeAllConnections()
      api.close()
      await delay(1900)
      rmSync(temp, { force: true, recursive: true, maxRetries: 5 })
    }
  }
)
