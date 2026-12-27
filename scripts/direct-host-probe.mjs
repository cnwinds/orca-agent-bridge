// Windows 联调。真实 Orca、启动器和中心 Pi CLI，模型为回环模拟，配对只在内存。不读取实际账号。
// 用法 node --experimental-strip-types scripts/direct-host-probe.mjs [启动器]
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Controller } from '../src/core/controller.ts'
import { probeCodex } from '../src/core/platform.ts'
import { hostedId } from '../src/native/hosted.ts'
import { localCommands } from '../src/native/orca-commands.ts'
import { defaultUsage } from '../src/protocol.ts'
import { probeNativeHost } from './native-host-probe.mjs'
import { act, freePort, piFixture, piModel, services, textFixture, until } from './probe-fixture.mjs'

const cursorModel = 'grok-4.7'
const command = 'Get-Content -Raw marker.txt'
// 部分模型会把自己的工具标记当正文输出。中心应要求重新调用，窗口里不能出现这段原文。
const leaked =
  '<｜DSML｜function_calls>\n<｜DSML｜invoke name="run_command">\n<｜DSML｜parameter name="command" string="true">' +
  command +
  '</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>'

const source = resolve(process.argv[2] || 'dist/device-bridge/launchers/win32-x64.exe')
const digest = createHash('sha256').update(readFileSync(source)).digest('hex')
const { binary } = await probeCodex()
for (const agent of ['pi', 'cursor']) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-direct-host-')))
  const cwd = join(root, 'project')
  mkdirSync(cwd)
  const project = { id: 'workspace', name: 'test', path: cwd }
  const marker = randomUUID()
  writeFileSync(join(cwd, 'marker.txt'), marker)
  const model = agent === 'pi' ? piModel : cursorModel
  const labels = {
    [piModel]: '🔗 test · GLM 5.3 Flash',
    [hostedId('cursor', cursorModel)]: '🔗 test · Cursor · Grok 4.7'
  }
  // 只有工具结果带回标记后才给出标记。
  const busyMessage = '排队前的请求'
  const nextMessage = '在执行时追加的请求'
  const allowFinish = Promise.withResolvers()
  const pi = await piFixture(root, async (packet, count) => {
    if (count === 5) {
      await Promise.race([allowFinish.promise, wait(12000, undefined, { ref: false })])
      return { content: '前一轮已结束' }
    }
    if (count === 6) return { content: '已处理排队消息' }
    return count === 1
      ? { content: leaked }
      : JSON.stringify(packet).includes(marker)
        ? { content: marker }
        : { command }
  })
  const cursor = textFixture(
    { id: 'cursor', name: 'Cursor', model: cursorModel, displayName: 'Grok 4.7' },
    (prompt) => (prompt.includes(marker) ? { content: marker } : { command })
  )
  const host = new Controller(
    { binary, adapters: { pi: pi.adapter, cursor } },
    { ...services(), usageFile: join(root, 'ledger', 'usage.sqlite') }
  )
  let work, approvals
  let approved = 0
  try {
    await host.init('test')
    const address = '127.0.0.1'
    await act(host, 'startHost', { address, port: await freePort(), name: 'test', autoStart: false })
    await act(host, 'setUsage', { settings: { ...defaultUsage(), mode: 'observe' } })
    const { version } = await probeNativeHost({
      cwd,
      prompt: '读取随机标记',
      expected: marker,
      mode: 'ask',
      nativeModel: agent === 'pi' ? piModel : hostedId('cursor', cursorModel),
      effort: 'high',
      expectedModels: Object.keys(labels),
      expectedLabels: labels,
      timeout: 60000,
      async configureHost(profile) {
        const commands = () => localCommands(profile)
        const initial = await commands().read(true)
        assert.equal(initial.pi, '')
        work = new Controller(
          { binary },
          {
            ...services(),
            commandSettings: commands,
            nativeInstall: { source, digest, directory: join(root, 'native') },
            focus: async () => project,
            projects: async () => [project]
          }
        )
        await work.init('test')
        const { invitation } = (await act(host, 'invite')).host
        await act(work, 'pair', { name: 'test-work', invitation })
        await until(work, (s) => s.client.status === 'pending')
        const { id } = host.snapshot().host.pending[0]
        await act(host, 'decide', { id, accept: true })
        for (const [service, granted] of [
          ['pi', piModel],
          ['cursor', cursorModel]
        ]) {
          await act(host, 'hostModels', { agent: service })
          await act(host, 'setAccess', { id, agent: service, models: [granted] })
        }
        await until(
          work,
          (s) => !s.client.configuring && s.native.status === 'armed' && s.native.providers.length === 2
        )
        const { pi: applied, ...others } = await commands().read(true)
        assert.match(applied, /^"[^"]+" --orca-pi$/)
        assert.deepEqual({ pi: '', ...others }, initial, '只能接管 Pi 入口')
        assert.equal(work.snapshot().native.fullAccess, false)
        approvals = setInterval(() => {
          const approval = work.snapshot().sessions.find((s) => s.approval)?.approval
          if (!approval) return
          assert.ok(approval.command.includes(command))
          approved++
          void work.act({ type: 'approve', id: approval.id, accept: true })
        }, 100)
        console.log(agent, '仅接管 Pi 入口，两项服务已在同一目录')
      },
      followup: { prompt: '再说一次', expected: marker },
      async beforeClose(history, { cli, read, id }) {
        assert.doesNotMatch(JSON.stringify(history.entries), /DSML|"bridge"/)
        assert.deepEqual(
          history.entries.filter((e) => e.kind === 'tool').map((e) => [e.name, e.state]),
          // 逐次审批时另有一条提示，引导用户到侧栏确认。
          [
            ['bash', 'completed'],
            ['工作机', 'completed']
          ]
        )
        assert.ok(approved > 0)
        const usage = host.snapshot().host.devices[0].usage.today
        // Pi 四次请求依次为漏出标记、重新调用、答复和第二轮。文本协议没有第一步。
        assert.deepEqual(
          [usage.turns, usage.tokens, usage.models[0].agent, usage.models[0].model],
          [2, agent === 'pi' ? 88 : 66, agent, model]
        )
        if (agent === 'pi') {
          assert.equal(pi.requests.length, 4)
          assert.ok(pi.requests.every((r) => r.tools.length === 4 && r.reasoning_effort === 'high'))
          // --now 让 Orca 在忙碌时立即写入 Pi RPC，复现聊天框点击发送后的交付路径。
          await cli('agent', 'send', id, busyMessage)
          for (let i = 0; i < 200 && pi.requests.length < 5; i++) await wait(50)
          assert.equal(pi.requests.length, 5)
          const [result] = await Promise.all([
            cli('agent', 'send', id, nextMessage, '--now'),
            wait(1500).then(() => {
              assert.equal(pi.requests.length, 5)
              allowFinish.resolve()
            })
          ])
          assert.equal(result.status, 'accepted')
          const after = await read(nextMessage, '已处理排队消息')
          // Orca 按提交时间显示用户消息。逐角色核对记录，再用模型实际收到的上下文核对执行顺序。
          const added = after.entries.filter((e) =>
            [busyMessage, nextMessage, '前一轮已结束', '已处理排队消息'].includes(e.text)
          )
          const texts = (role) => added.filter((e) => e.role === role).map((e) => e.text)
          assert.deepEqual(texts('user'), [busyMessage, nextMessage])
          assert.deepEqual(texts('assistant'), ['前一轮已结束', '已处理排队消息'])
          assert.equal(pi.requests.length, 6)
          assert.ok(!JSON.stringify(pi.requests[4]).includes(nextMessage))
          assert.ok(JSON.stringify(pi.requests[5]).includes(nextMessage))
          assert.ok(JSON.stringify(pi.requests[5]).includes('前一轮已结束'))
          console.log('Orca 忙碌中追加消息按顺序完成，历史记录无重复')
        }
        const [session] = work.snapshot().sessions
        assert.equal(session.fullAccess, false)
        assert.equal(session.agent, agent)
        assert.equal(session.label, agent === 'pi' ? 'GLM 5.3 Flash' : 'Grok 4.7')
        await act(work, 'disconnect')
        assert.deepEqual(work.snapshot().nativeCommands, {})
      }
    })
    console.log('Orca', version, agent, 'Pi Chat 两轮通过，命令在工作机执行并显示为工具卡片')
  } finally {
    clearInterval(approvals)
    await work?.shutdown()
    await host.shutdown()
    pi.close()
    await wait(500)
    rmSync(root, { force: true, recursive: true, maxRetries: 8, retryDelay: 200 })
  }
}
