import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { WorkFiles } from '../src/agents/hooked/channel.ts'
import { dshOperation } from '../src/agents/hooked/dsh-tools.ts'
import { serveConnection } from '../src/core/center.ts'
import { Conversation } from '../src/core/conversation.ts'
import { cleanCatalog } from '../src/core/models.ts'
import type { Link } from '../src/core/transport.ts'
import type { TextAgent } from '../src/agents/types.ts'

test(
  '同一设备的两次结构化会话，审批隔离、取消、外部修改与断开均不串写',
  { timeout: 15000 },
  async (t) => {
    let receive!: (p: unknown) => void, end!: () => void
    const views = new Map<string, Conversation>()
    const events: string[] = []
    const errors: string[] = []
    const requests: string[] = []
    const catalog = cleanCatalog({ data: [{ model: 'demo' }] })
    const adapter: TextAgent = {
      id: 'dsh',
      name: 'demo',
      models: async () => catalog,
      requiresTools: 2,
      run: async () => assert.fail('不应降级'),
      open: async (host) => {
        const files = new WorkFiles(host)
        return {
          close() {},
          async send({ delta, text }) {
            const r = await files.run('fs.read', { path: 'file.txt' })
            const result = await dshOperation(files, 'edit_file', {
              file_path: 'file.txt',
              old_string: r.content,
              new_string: text
            })
            delta(String(result.error || 'changed'))
          }
        }
      }
    }
    const link: Link = {
      id: randomUUID(),
      name: 'demo',
      access: { dsh: '*' },
      send(value) {
        const p = value as Record<string, unknown>
        if (p.kind === 'agyTool') requests.push(String(p.tool))
        queueMicrotask(() => views.get(String(p.sid))?.receive(structuredClone(p)))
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
    serveConnection(link, { binary: '', adapters: { dsh: adapter } })
    t.after(() => end())
    receive({ kind: 'nativeModels', agent: 'dsh', sid: randomUUID() })
    await wait(1)
    const open = async (name: string) => {
      const path = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-ops-')))
      const file = join(path, 'file.txt')
      writeFileSync(file, name)
      const w = new Conversation(
        {
          project: { name, path },
          model: 'demo',
          agent: 'dsh',
          chat: true,
          fullAccess: false,
          event: (e) => {
            if (e.type === 'complete') events.push(e.text)
          },
          ended: (e) => errors.push(e)
        },
        {
          binary: '',
          send: (p) => queueMicrotask(() => receive(structuredClone(p))),
          backlog: () => 0,
          changed() {},
          closed() {}
        }
      )
      t.after(async () => {
        w.stop()
        await rm(path, { recursive: true, force: true })
      })
      views.set(w.view.id, w)
      w.start()
      await w.ready
      return { w, file }
    }
    const a = await open('one'),
      b = await open('two')
    const until = async (test: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        if (test()) return
        await wait(5)
      }
      assert.fail('未收到预期状态')
    }
    a.w.send('first')
    b.w.send('second')
    await until(() => !!a.w.view.approval && !!b.w.view.approval)
    const stale = a.w.view.approval!.id
    assert.throws(() => b.w.approve(stale, true))
    a.w.cancel()
    b.w.approve(b.w.view.approval!.id, true)
    await until(() => a.w.view.status === 'ready' && b.w.view.status === 'ready')
    assert.throws(() => a.w.approve(stale, true))
    assert.equal(readFileSync(a.file, 'utf8'), 'one')
    assert.equal(readFileSync(b.file, 'utf8'), 'second')
    assert.ok(events.includes('changed'))
    assert.equal(requests.filter((n) => n === 'fs.write').length, 2)
    b.w.send('third')
    await until(() => !!b.w.view.approval)
    writeFileSync(b.file, 'external')
    b.w.approve(b.w.view.approval!.id, true)
    await until(() => events.includes('conflict'))
    assert.equal(readFileSync(b.file, 'utf8'), 'external')
    a.w.send('after')
    await until(() => !!a.w.view.approval)
    const expired = a.w.view.approval!.id
    end()
    a.w.stop()
    assert.throws(() => a.w.approve(expired, true))
    assert.equal(readFileSync(a.file, 'utf8'), 'one')
    assert.deepEqual(errors, [])
  }
)
