// 回环模拟模型。使用临时工作机、中心、真实 Pi 和真实 Orca 原生宿主，不连接用户的模型服务。
import { createServer } from 'node:http'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { discoverPiProfiles } from '../src/agents/pi-profiles.ts'
import { localCommands } from '../src/native/orca-commands.ts'
import { launcher } from './native-launcher.ts'
import { probeNativeHost } from './native-host-probe.mjs'

export async function fixture(dir, code) {
  const home = join(dir, 'pi-home')
  const path = join(home, '.pi', 'profiles', 'demo')
  mkdirSync(path, { recursive: true })
  const model = 'local-probe/text-one'
  const seen = []
  const reply = (text) => {
    const bridge = /"bridge":"([0-9a-f]{32})"/.exec(text)?.[1]
    if (!bridge) return 'missing'
    if (text.includes(code)) return code
    return JSON.stringify({ bridge, tool: 'read_file', args: { path: 'marker.txt' } })
  }
  const http = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const packet = JSON.parse(body)
    seen.push({ model: packet.model, effort: packet.reasoning_effort, tools: packet.tools })
    const last = packet.messages.at(-1).content
    const content = reply(Array.isArray(last) ? last.map((v) => v.text ?? '').join('') : last)
    console.log(
      '本地模型收到请求',
      packet.model,
      packet.reasoning_effort,
      typeof last,
      content === 'missing' ? '格式异常' : content === code ? '返回标记' : '读取文件'
    )
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const delta of [{ role: 'assistant', content }, {}])
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'demo',
            object: 'chat.completion.chunk',
            created: 1,
            model: packet.model,
            choices: [{ index: 0, delta, finish_reason: delta.content ? null : 'stop' }]
          }) +
          '\n\n'
      )
    res.end('data: [DONE]\n\n')
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  writeFileSync(
    join(path, 'models.json'),
    JSON.stringify({
      providers: {
        'local-probe': {
          baseUrl: 'http://127.0.0.1:' + http.address().port + '/v1',
          api: 'openai-completions',
          apiKey: 'fixture',
          models: [
            { id: 'text-one', name: 'One', reasoning: true },
            { id: 'text-two', name: 'Two' }
          ]
        }
      }
    })
  )
  writeFileSync(
    join(path, 'settings.json'),
    JSON.stringify({ defaultProvider: 'local-probe', defaultModel: 'text-two' })
  )
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMP: home,
    TEMP: home,
    TMPDIR: home,
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    PATH: ''
  }
  const cursor = {
    id: 'cursor',
    name: 'Cursor',
    models: async () => ({ model: 'other', data: [{ model: 'other' }, { model: 'cursor-local' }] }),
    run: async ({ prompt, model }) => {
      assert.equal(model, 'cursor-local')
      return reply(prompt)
    }
  }
  return {
    profiles: {
      pi: () => discoverPiProfiles(env),
      cursor: () => [{ id: 'command', label: 'demo', adapter: cursor }]
    },
    // 如果中心误用默认入口，测试立即失败，避免触达任何真实账号。
    adapters: Object.fromEntries(
      ['pi', 'cursor'].map((id) => {
        const unexpected = async () => {
          throw Error('隔离会话意外调用默认适配器')
        }
        return [id, { id, name: id, models: unexpected, run: unexpected }]
      })
    ),
    close() {
      http.closeAllConnections()
      http.close()
    },
    async verify({ center, work, workServices, act, until, id, workspace }) {
      const shared = {
        workspaceId: workspace.id,
        workspacePath: workspace.path,
        host: '中心',
        fullAccess: false,
        model: ''
      }
      const grant = async (agent, selected) => {
        const { host } = await act(center, { type: 'loadProfiles', agent })
        const { accounts, enabled } = host.profilePools[agent]
        assert.equal(enabled, false)
        assert.deepEqual(
          accounts.map((item) => item.label),
          ['demo']
        )
        await act(center, { type: 'setProfilePool', agent, enabled: true, ids: [accounts[0].id] })
        const s = await act(center, { type: 'hostModels', agent })
        assert.equal(s.host.catalog.models.length, 2)
        assert.ok((await center.act({ type: 'setAccess', id, agent, models: ['bogus'] })).error)
        await act(center, { type: 'setAccess', id, agent, models: [selected] })
        await until((s) => s.client.agents?.includes(agent))
      }
      await grant('cursor', 'cursor-local')
      await grant('pi', model)
      const arm = { ...shared, type: 'armNative', providers: ['cursor', 'pi'], remember: 'project' }
      const result = await probeNativeHost({
        cwd: workspace.path,
        configureHost: async (profile) => {
          workServices.commandSettings = () => localCommands(profile)
          assert.deepEqual(await localCommands(profile).read(), { codex: '', antigravity: '' })
          assert.ok((await work.act({ type: 'configureCommands', target: 'both' })).error)
          assert.equal(work.snapshot().native.command, '')
          const setup = await act(work, { type: 'configureCommands', target: 'codex' })
          assert.deepEqual(setup.nativeCommands, { codex: 'managed' })
          assert.deepEqual(await localCommands(profile).read(), {
            codex: setup.native.command,
            antigravity: ''
          })
          await act(work, { type: 'restoreCommand', target: 'codex' })
          assert.deepEqual(await localCommands(profile).read(), { codex: '', antigravity: '' })
          await act(work, { type: 'configureCommands', target: 'codex' })
          assert.ok((await work.act({ ...arm, model: 'local-probe/text-two' })).error)
          const armed = await act(work, arm)
          assert.deepEqual(armed.native.providers, ['cursor', 'pi'])
          assert.ok((await work.act({ type: 'restoreCommand', target: 'codex' })).error)
          console.log('临时工作机已测试一键生成、配置、恢复和重新配置 Codex Command，已授权时拒绝还原。')
          // 先验证 Cursor 实际收发，再让 Orca 用同一项目的授权新建 Pi 会话。
          const cwd = workspace.path
          const cli = launcher(armed.native.command.split('"')[1], cwd, env)
          try {
            assert.match(await cli.init(), /orca-device-bridge/)
            const menu = (await cli.rpc('model/list')).result
            assert.deepEqual(menu.data.map((r) => r.model).sort(), [
              'bridge-cursor/cursor-local',
              'bridge-pi/' + model
            ])
            const opts = { cwd, approvalPolicy: 'on-request', sandbox: 'read-only' }
            assert.ok((await cli.rpc('thread/start', { ...opts, model: 'bridge-cursor/other' })).error)
            assert.equal(work.snapshot().native.status, 'armed')
            const start = await cli.rpc('thread/start', { ...opts, model: 'bridge-cursor/cursor-local' })
            const threadId = start.result?.thread?.id
            assert.ok(threadId, JSON.stringify(start.error))
            assert.equal(work.snapshot().native.agent, 'cursor')
            assert.equal(center.snapshot().host.profilePools.cursor.accounts[0].busy, 1)
            assert.equal(work.snapshot().chat.model, 'cursor-local')
            const turn = await cli.rpc('turn/start', {
              threadId,
              input: [{ type: 'text', text: '读取 marker.txt' }],
              approvalPolicy: 'on-request',
              sandboxPolicy: { type: 'readOnly' }
            })
            assert.ok(turn.result?.turn?.id, JSON.stringify(turn.error))
            const done = await cli.wait((e) => e.method === 'turn/completed')
            assert.equal(done.params.turn.status, 'completed')
            const answer = await cli.wait(
              (e) =>
                e.method === 'item/completed' &&
                e.params.item.type === 'agentMessage' &&
                e.params.item.phase === 'final_answer'
            )
            assert.equal(answer.params.item.text, code)
            assert.equal('messages' in work.snapshot().chat, false)
            assert.ok((await cli.rpc('thread/unsubscribe', { threadId })).result)
            await until((s) => s.native.status === 'armed')
          } finally {
            await cli.close()
          }
          console.log('原生会话已验证 Cursor 模拟适配器、限选模型和工作机工具。')
        },
        mode: 'ask',
        nativeModel: 'bridge-pi/' + model,
        expectedModels: ['bridge-pi/' + model, 'bridge-cursor/cursor-local'],
        expectedProviders: { ['bridge-pi/' + model]: 'Pi', 'bridge-cursor/cursor-local': 'Cursor' },
        effort: 'high',
        prompt: '读取 marker.txt，仅返回标记。',
        expected: code,
        beforeClose: async () => {
          const s = work.snapshot()
          assert.equal(s.native.agent, 'pi')
          const { profilePools } = center.snapshot().host
          assert.equal(profilePools.cursor.accounts[0].busy, 0)
          assert.equal(profilePools.pi.accounts[0].busy, 1)
          assert.equal(s.native.status, 'active')
          assert.equal(s.native.effort, 'high')
          assert.equal(s.chat.model, model)
          assert.equal(seen.length, 2)
          assert.ok(seen.every((r) => r.model === 'text-one' && r.effort === 'high' && !r.tools?.length))
          // 自动授权需要核对当前启动设置，必须在临时 Orca 仍运行时验证重连和断开。
          await act(center, { type: 'setAccess', id, agent: 'pi', models: [] })
          await until(
            (s) =>
              s.client.status === 'online' &&
              s.client.agents?.length === 1 &&
              s.native.status === 'armed'
          )
          assert.deepEqual(work.snapshot().native.providers, ['cursor'])
          const settings = workServices.commandSettings()
          assert.equal((await settings.read()).codex, s.native.command)
          console.log('收紧权限后已重连，启动命令保留，原项目自动授权没有绕过新的限制。')
          const disconnected = await act(work, { type: 'disconnect' })
          assert.equal(disconnected.client.saved, true)
          assert.equal(disconnected.native.blocked, undefined)
          assert.deepEqual(await settings.read(), { codex: '', antigravity: '' })
          assert.deepEqual(disconnected.nativeCommands, {})
          console.log('工作机手动断开后真实 Orca 已恢复原值，配对保留。')
        }
      })
      console.log('真实原生 Chat + Pi 1.8 独立配置 + 回环模拟模型 + 工作机工具已通过', result.version)
    }
  }
}
