import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HookUnavailable, type TextAgent } from '../src/agents/types.ts'
import { TextSession } from '../src/agents/session.ts'
import { Conversation } from '../src/core/conversation.ts'
import { cleanCatalog } from '../src/core/models.ts'
import type { CodexEvent } from '../src/core/api.ts'

const catalog = cleanCatalog({ data: [{ model: 'demo' }] })
function start(tools?: 2, fail?: 'before' | 'after') {
  const events: CodexEvent[] = []
  const calls: string[] = []
  const adapter: TextAgent = {
    id: 'cursor',
    name: 'test',
    requiresTools: 2,
    models: async () => catalog,
    run: async () => {
      calls.push('text')
      return 'legacy'
    },
    open: async (host) => {
      calls.push('open')
      assert.equal(host.workspace, '/fixture')
      return {
        close() {},
        async send(input) {
          if (fail === 'before') throw new HookUnavailable()
          const result = await host.tool('fs.read', { path: 'data.txt' })
          if (fail === 'after') throw new HookUnavailable()
          input.delta(String(JSON.parse(result).content.length))
        }
      }
    }
  }
  const session = new TextSession({
    adapter,
    tools,
    model: 'demo',
    workspace: '/fixture',
    catalog,
    windows: false,
    fullAccess: false,
    emit: (e) => events.push(e),
    fatal: () => assert.fail(),
    tool: (packet) => {
      calls.push(packet.tool)
      session.result({ ...packet, output: JSON.stringify({ content: 'a'.repeat(90000) }) })
    }
  })
  return { session, events, calls }
}
test('协商只对支持结构化操作的服务声明 tools 2', () => {
  for (const agent of ['dsh', 'cursor', 'pi', 'kiro'] as const) {
    const packets: Record<string, unknown>[] = []
    const w = new Conversation(
      {
        agent,
        project: { name: 'fixture', path: '/fixture' },
        model: 'demo',
        fullAccess: false,
        chat: true,
        event() {},
        ended() {}
      },
      { binary: '', send: (p) => packets.push(p), backlog: () => 0, changed() {}, closed() {} }
    )
    w.start()
    assert.equal(packets[0].tools, ['cursor', 'dsh'].includes(agent) ? 2 : undefined)
    w.stop()
  }
})
test('旧工作机不进入接管，两个会话互不影响，长 JSON 完整保留', async () => {
  const a = start(),
    b = start(2)
  await Promise.all(
    [a, b].map(async ({ session }) => {
      await session.start()
      await session.send('test', undefined, undefined, {}, 'turn')
      session.close()
    })
  )
  assert.deepEqual(a.calls, ['text'])
  assert.deepEqual(b.calls, ['open', 'fs.read'])
  assert.deepEqual(b.events.at(-1), { type: 'complete', text: '90000' })
})
test('只在第一条消息交付前允许降级一次，工具执行后失败不得重发', async () => {
  for (const failure of ['before', 'after'] as const) {
    const { session, events, calls } = start(2, failure)
    await session.start()
    await session.send('test', undefined, undefined, {}, 'a')
    if (failure === 'before') {
      await session.send('next', undefined, undefined, {}, 'b')
      assert.deepEqual(calls, ['open', 'text', 'text'])
      assert.equal(events.filter((e) => e.type === 'tool').length, 1)
    } else {
      assert.deepEqual(calls, ['open', 'fs.read'])
      assert.equal(events.at(-1)?.type, 'failure')
    }
    session.close()
  }
})
