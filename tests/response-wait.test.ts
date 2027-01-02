import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import type { TextAgent, WorkChat } from '../src/agents/types.ts'
import { extraAgent, providers } from '../src/core/access.ts'
import { serveConnection } from '../src/core/center.ts'
import { Conversation } from '../src/core/conversation.ts'
import { cleanCatalog } from '../src/core/models.ts'
import type { Link } from '../src/core/transport.ts'
import type { NativeEvent } from '../src/native/types.ts'

// Codex 和 Antigravity 有独立的进程协议测试。其余注册项走实际中心、轮次协议和工作机，
// 只替换外部模型。这里注入重试是验证传输能力，不代表各家 CLI 都会发出此事件。
for (const agent of providers.filter(extraAgent)) {
  test(agent + ' 从中心同步等待和可选重试数据，恢复、旧轮次、取消、旧工作机', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    let now = 0
    t.mock.method(performance, 'now', () => now)
    async function tick(ms: number) {
      now += ms
      t.mock.timers.tick(ms)
      await flush()
    }
    const native: NativeEvent[] = []
    const requests: Parameters<WorkChat['send']>[0][] = []
    let finish!: () => void
    const adapter: TextAgent = {
      id: agent,
      name: agent,
      models: async () => cleanCatalog({ data: [{ model: 'demo' }] }),
      run: async () => assert.fail('不应降级'),
      open: async () => ({
        close() {},
        async send(input) {
          requests.push(input)
          await new Promise<void>((resolve) => {
            finish = resolve
            input.signal.addEventListener('abort', () => resolve(), { once: true })
          })
        }
      })
    }
    let receive!: (packet: unknown) => void
    let end!: () => void
    let legacy = false
    const link: Link = {
      id: randomUUID(),
      name: '测试',
      access: { [agent]: '*' },
      send(p) {
        const packet = structuredClone(p) as Record<string, unknown>
        if (packet.sid === w.view.id) queueMicrotask(() => w.receive(packet))
      },
      onMessage(fn) {
        receive = fn
      },
      onClose(fn) {
        end = fn
      },
      close() {
        end()
      }
    }
    const w = new Conversation(
      {
        agent,
        model: 'demo',
        chat: true,
        fullAccess: false,
        project: { name: 'demo', path: process.cwd() },
        event: (e) => native.push(e),
        ended() {}
      },
      {
        binary: '',
        backlog: () => 0,
        changed() {},
        closed() {},
        send(p) {
          const packet = structuredClone(p)
          if (legacy) delete packet.responseWait
          queueMicrotask(() => receive(packet))
        }
      }
    )
    let preparing: Promise<void> | undefined
    serveConnection(link, {
      binary: '',
      adapters: { [agent]: adapter },
      ensureCli: async () => preparing
    })
    t.after(() => {
      w.stop()
      end()
    })
    receive({ kind: 'nativeModels', agent, sid: randomUUID() })
    await flush()
    // 模型已列出，启动会话时模拟 CLI 准备超过半小时。中心和工作机都不能抢先断开。
    let release!: () => void
    preparing = new Promise<void>((resolve) => {
      release = resolve
    })
    w.start()
    await flush()
    await tick(31 * 60_000)
    release()
    await w.ready
    const wait = () => w.view.responseWait
    w.send('一')
    await flush()
    const first = requests[0]
    assert.ok(first)
    first.retry?.(1, 5)
    await tick(1999)
    first.retryEnd?.()
    await flush()
    assert.equal(wait(), undefined)
    assert.ok(!native.some((e) => e.type === 'responseWait'))
    await tick(14999)
    assert.equal(wait(), undefined)
    await tick(1)
    assert.deepEqual(wait(), { phase: 'waiting', elapsedSeconds: 15 })
    await tick(608_000)
    first.retry?.()
    await tick(1999)
    assert.equal(wait()?.phase, 'waiting')
    await tick(1)
    assert.deepEqual(wait(), { phase: 'retrying', elapsedSeconds: 625 })
    first.retry?.(2)
    first.retry?.(2, 8)
    first.retry?.(2, 8)
    await flush()
    assert.deepEqual(wait(), { phase: 'retrying', attempt: 2, maxAttempts: 8, elapsedSeconds: 625 })
    assert.equal(native.filter((e) => e.type === 'responseWait' && e.phase === 'retrying').length, 3)
    // 后续事件缺少数字或相互矛盾时，不能沿用上次的上限或次数。
    first.retry?.(2)
    await flush()
    assert.deepEqual(wait(), { phase: 'retrying', attempt: 2, elapsedSeconds: 625 })
    first.retry?.()
    await flush()
    assert.deepEqual(wait(), { phase: 'retrying', elapsedSeconds: 625 })
    first.retry?.(3, 8)
    first.retry?.(9, 8)
    await flush()
    assert.deepEqual(wait(), { phase: 'retrying', elapsedSeconds: 625 })
    await tick(1_400_000)
    first.retry?.(4, 8)
    await flush()
    assert.deepEqual(wait(), { phase: 'retrying', attempt: 4, maxAttempts: 8, elapsedSeconds: 2025 })
    first.retryEnd?.()
    await flush()
    assert.equal(wait(), undefined)
    await tick(15000)
    assert.equal(wait()?.phase, 'waiting')
    first.progress?.()
    await flush()
    assert.equal(wait(), undefined)
    first.retry?.(4, 3)
    await tick(2000)
    assert.deepEqual(wait(), { phase: 'retrying', elapsedSeconds: 2 })
    first.delta('已恢复')
    finish()
    await flush()
    assert.equal(wait(), undefined)
    assert.equal(w.view.status, 'ready')
    w.send('二')
    await flush()
    first.retry?.(8, 9)
    await flush()
    assert.equal(wait(), undefined)
    requests[1].retry?.(7)
    await tick(2000)
    assert.deepEqual(wait(), { phase: 'retrying', attempt: 7, elapsedSeconds: 2 })
    w.cancel()
    await flush()
    assert.equal(wait(), undefined)
    legacy = true
    w.send('三')
    await flush()
    requests[2].retry?.(2, 4)
    await tick(20000)
    assert.equal(wait(), undefined)
    requests[2].delta('完成')
    finish()
    await flush()
    assert.equal(requests.length, 3)
  })
}
