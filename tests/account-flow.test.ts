import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { serveConnection, type Runtime } from '../src/core/center.ts'
import { CodexPool } from '../src/core/codex-pool.ts'
import { cleanCatalog } from '../src/core/models.ts'
import {
  Diagnostics,
  Fault,
  fault,
  messages,
  newRef,
  sanitize,
  type Code
} from '../src/core/diagnostics.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import type { Link } from '../src/core/transport.ts'
import type { AccountRow } from '../src/native/orca-accounts.ts'

const diagnostics = () => new Diagnostics(new DiagnosticStore(undefined, sanitize))
const secret = /private-marker|example\.invalid|\/fixture\//

function account(): AccountRow {
  return {
    id: 'one',
    email: 'one@example.invalid',
    home: '/fixture/one',
    session: 80,
    weekly: 70,
    updatedAt: Date.now()
  }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { resolve, promise }
}

// 从正常读取的快照取得持久化用的账号标识，再构造读取失败的账号池。
async function accountIds(rows: AccountRow[]) {
  const seed = new CodexPool(
    async () => rows,
    async () => cleanCatalog({ data: [{ model: 'shared' }] }),
    () => {},
    new AbortController().signal
  )
  await seed.refresh()
  return seed.snapshot().accounts!.map((row) => row.id)
}

function device(runtime: Runtime) {
  const packets: Record<string, any>[] = []
  const waiters = new Set<() => void>()
  let receive!: (value: unknown) => void
  let finish!: () => void
  let closed = false
  const link: Link = {
    id: randomUUID(),
    name: '模拟工作机',
    access: { codex: '*' },
    send: (packet) => {
      packets.push(packet as Record<string, any>)
      for (const wake of [...waiters]) wake()
    },
    onMessage: (callback) => {
      receive = callback
    },
    onClose: (callback) => {
      finish = callback
    },
    close: () => {
      if (closed) return
      closed = true
      finish()
    }
  }
  serveConnection(link, runtime)
  function wait(predicate: (packet: Record<string, any>) => boolean) {
    return new Promise<Record<string, any>>((resolve) => {
      const check = () => {
        const found = packets.find(predicate)
        if (!found) return
        waiters.delete(check)
        resolve(found)
      }
      waiters.add(check)
      check()
    })
  }
  function send(packet: Record<string, unknown>) {
    receive(packet)
  }
  return {
    packets,
    link,
    close: () => link.close(),
    models(ref: string) {
      const sid = randomUUID()
      const reply = wait((packet) => packet.kind === 'nativeModels' && packet.sid === sid)
      send({ kind: 'nativeModels', sid, ref })
      return reply
    },
    start(model: string, ref: string) {
      const sid = randomUUID()
      const reply = wait(
        (packet) => packet.kind === 'event' && packet.sid === sid && packet.event?.type === 'closed'
      )
      send({ kind: 'start', sid, model, workspace: '/project', ref })
      return reply
    }
  }
}

function assertSafe(value: unknown, ids: string[] = []) {
  const wire = JSON.stringify(value)
  assert.doesNotMatch(wire, secret)
  for (const id of ids) assert.ok(!wire.includes(id), '账号标识不应出现在对端数据中')
}

async function assertDiagnostic(
  center: Diagnostics,
  ref: string,
  stage: string,
  code: Code,
  timeout = false
) {
  const page = await center.query({ ref }, [])
  assert.equal(page.total, 1)
  const row = page.rows[0]
  assert.equal(row.ref, ref)
  assert.equal(row.agent, 'codex')
  assert.equal(row.stage, stage)
  assert.equal(row.code, code)
  assert.equal(row.stoppedBy, timeout ? 'timeout' : undefined)
  assertSafe(page)
}

function mockRuntime(center: Diagnostics, pool: CodexPool): Runtime {
  return { binary: '', diagnostics: center, codexPool: pool }
}

test('账号快照失败经账号池、中心启动和目录响应保留编号、阶段与原因，恢复后可读取目录', async (t) => {
  const rows = [account()]
  const ids = await accountIds(rows)
  const cases = [
    [fault('ACCOUNT_TIMEOUT', { stoppedBy: 'timeout' }), 'ACCOUNT_TIMEOUT'],
    [fault('ACCOUNT_READ_FAILED'), 'ACCOUNT_READ_FAILED'],
    [fault('ACCOUNT_INVALID'), 'ACCOUNT_INVALID'],
    [Error('账号读取失败 private-marker one@example.invalid /fixture/one'), 'ACCOUNT_READ_FAILED']
  ] as const
  for (const [error, code] of cases) {
    const center = diagnostics()
    let probes = 0
    let failure: unknown = error
    const pool = new CodexPool(
      async () => {
        if (failure) throw failure
        return rows
      },
      async (row) => {
        probes++
        return cleanCatalog({ data: [{ model: 'shared' }, { model: row.id }] })
      },
      () => {},
      new AbortController().signal
    )
    pool.configure({ enabled: true, ids })

    await assert.rejects(pool.catalog(new AbortController().signal), (e) => {
      assert.ok(e instanceof Fault)
      assert.equal(e.code, code)
      assert.equal(e.details.stoppedBy, code === 'ACCOUNT_TIMEOUT' ? 'timeout' : undefined)
      assert.doesNotMatch(e.message, secret)
      return true
    })
    assert.equal(probes, 0)

    const runtime = mockRuntime(center, pool)
    const work = device(runtime)
    t.after(() => work.close())

    const catalogRef = newRef()
    const catalog = await work.models(catalogRef)
    assert.equal(catalog.error, messages[code])
    assert.deepEqual(catalog.diagnostic, { ref: catalogRef, code })
    assert.equal(probes, 0)
    assertSafe(catalog, ids)
    await assertDiagnostic(center, catalogRef, 'catalog', code, code === 'ACCOUNT_TIMEOUT')

    const startRef = newRef()
    const closed = await work.start('shared', startRef)
    assert.equal(closed.event.text, messages[code])
    assert.deepEqual(closed.diagnostic, { ref: startRef, code })
    assert.equal(probes, 0)
    assertSafe(closed, ids)
    await assertDiagnostic(center, startRef, 'start', code, code === 'ACCOUNT_TIMEOUT')
    assert.equal(
      work.packets.some((packet) => packet.kind === 'exec'),
      false
    )
    assert.equal(
      work.packets.some(
        (packet) =>
          packet.kind === 'event' && ['ready', 'complete', 'failure'].includes(packet.event?.type)
      ),
      false
    )

    failure = undefined
    const recovered = await work.models(newRef())
    assert.equal(recovered.error, undefined)
    assert.equal(recovered.catalog?.model, 'shared')
    assert.ok(probes > 0)
    work.close()
  }
})

test('账号读取暂停时并发目录请求只读取一次，失败后恢复目录可成功', async (t) => {
  const rows = [account()]
  const ids = await accountIds(rows)
  const center = diagnostics()
  let probes = 0
  let failure: unknown = fault('ACCOUNT_TIMEOUT', { stoppedBy: 'timeout' })
  let gate: Promise<void> | undefined
  let reads = 0
  const started = deferred()
  const pool = new CodexPool(
    async () => {
      reads++
      started.resolve()
      if (gate) await gate
      if (failure) throw failure
      return rows
    },
    async (row) => {
      probes++
      return cleanCatalog({ data: [{ model: 'shared' }, { model: row.id }] })
    },
    () => {},
    new AbortController().signal
  )
  pool.configure({ enabled: true, ids })
  const runtime = mockRuntime(center, pool)
  const first = device(runtime)
  const second = device(runtime)
  t.after(() => {
    first.close()
    second.close()
  })

  const paused = deferred()
  gate = paused.promise
  const refA = newRef()
  const refB = newRef()
  const a = first.models(refA)
  await started.promise
  assert.equal(reads, 1)
  const b = second.models(refB)
  await setImmediate()
  assert.equal(reads, 1)
  assert.equal(probes, 0)

  paused.resolve()
  const [replyA, replyB] = await Promise.all([a, b])
  assert.equal(reads, 1)
  for (const [reply, ref] of [
    [replyA, refA],
    [replyB, refB]
  ] as const) {
    assert.equal(reply.error, messages.ACCOUNT_TIMEOUT)
    assert.deepEqual(reply.diagnostic, { ref, code: 'ACCOUNT_TIMEOUT' })
    assertSafe(reply, ids)
  }
  assert.equal(probes, 0)
  await assertDiagnostic(center, refA, 'catalog', 'ACCOUNT_TIMEOUT', true)
  await assertDiagnostic(center, refB, 'catalog', 'ACCOUNT_TIMEOUT', true)

  failure = undefined
  gate = undefined
  const recovered = await first.models(newRef())
  assert.equal(recovered.error, undefined)
  assert.equal(recovered.catalog?.model, 'shared')
  assert.equal(reads, 2)
  assert.ok(probes > 0)
})
