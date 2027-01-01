import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDispatch } from '../src/control/dispatch.ts'
import { upgradeCenter } from '../src/control/upgrade.ts'
import { Controller } from '../src/core/controller.ts'
import { Maintenance } from '../src/core/maintenance.ts'
import { Sessions } from '../src/core/sessions.ts'
import type { CenterClient } from '../src/core/client.ts'
import { mkdtempSync, realpathSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function fixture() {
  const maintenance = new Maintenance()
  const sessions = new Map([['remote', { busy: true }]])
  maintenance.register(sessions)
  const controller = new Controller(
    { binary: '', maintenance },
    {
      secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
      getPrefs: async () => ({}),
      save: async () => {},
      projects: async () => [],
      focus: async () => null,
      notify() {}
    }
  )
  const dispatch = createDispatch({ controller, projects: async () => [], selectProject() {} })
  const request = (args: string[]) => dispatch({ args })
  const installed = controller.upgradeStatus().version
  let installs = 0
  const plan = {
    installed,
    version: '9.9.9',
    async apply(seal: () => Promise<void>, valid: () => boolean) {
      assert.equal(valid(), true)
      await seal()
      assert.equal(maintenance.status().busy, 0)
      ++installs
    }
  }
  return { maintenance, controller, sessions, request, plan, installs: () => installs }
}

test('中心兼作工作机时，准备升级不阻断已有审批，拒绝新会话与新消息', async (t) => {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), 'drain-test-')))
  t.after(() => rmdirSync(path))
  let draining = false
  let approved = false
  const view = {
    status: 'busy',
    approval: { id: 'prior' },
    agent: 'codex',
    model: 'm',
    fullAccess: false
  }
  const client = {
    concurrent: true,
    limit: 1,
    chat: true,
    open: () => ({
      ready: Promise.resolve({ model: 'm' }),
      view,
      stop() {},
      approve() {
        approved = true
        view.status = 'ready'
      }
    })
  } as unknown as CenterClient
  const sessions = new Sessions({
    client,
    projects: async () => [{ id: 'a', name: 'project', path }],
    offers: () => true,
    label: () => undefined,
    fullAccess: () => false,
    settled: async () => {},
    installing: () => false,
    draining: () => draining,
    started() {},
    released() {}
  })
  const window = sessions.window(path, () => {})
  await window.open('m', 'codex')
  draining = true
  assert.ok(sessions.working)
  await sessions.approve('prior', true)
  assert.ok(approved)
  assert.equal(sessions.working, false)
  await assert.rejects(window.send('test'), /准备升级/)
  await assert.rejects(window.open('m', 'codex'), /准备升级/)
  assert.equal(sessions.size, 1)
  window.stop()
})

test('真实控制入口区分远端忙碌和本机空闲，任务自然结束并持续空闲才安装一次', async (t) => {
  const { controller, maintenance, sessions, request, plan, installs } = fixture()
  t.after(() => controller.shutdown())
  const status = (await request(['status'])) as {
    host: { sessions: number; busy: number }
    work: { sessions: number }
  }
  assert.equal(status.work.sessions, 0)
  assert.equal(status.host.sessions, 1)
  assert.equal(status.host.busy, 1)
  let polls = 0
  const done = await upgradeCenter(plan, request, async () => {
    assert.ok(maintenance.draining)
    assert.equal(installs(), 0)
    if (++polls === 2) sessions.get('remote')!.busy = false
  })
  assert.equal(polls, 5)
  assert.equal(done.version, plan.version)
  assert.equal(installs(), 1)
  assert.equal(maintenance.draining, true)
})

test('等待到期不强制升级，原任务保留，自动解除接单限制', async (t) => {
  const { controller, maintenance, request, plan, installs } = fixture()
  t.after(() => controller.shutdown())
  await assert.rejects(
    upgradeCenter(plan, request, async () => {}),
    /空闲超时/
  )
  assert.deepEqual(maintenance.status(), { busy: 1, sessions: 1, draining: false })
  assert.equal(installs(), 0)
})

test('丢失控制连接、旧中心、版本变化和安装前出现任务均不放行', async (t) => {
  const { controller, maintenance, sessions, request, plan, installs } = fixture()
  t.after(() => controller.shutdown())
  const wait = async () => {}
  await assert.rejects(
    upgradeCenter(plan, async () => undefined, wait),
    /未确认/
  )
  await assert.rejects(upgradeCenter({ ...plan, installed: 'old' }, request, wait), /未确认/)
  assert.equal(maintenance.draining, false)
  sessions.clear()
  await assert.rejects(
    upgradeCenter(plan, request, async () => {
      throw Error('断连')
    }),
    /断连/
  )
  assert.equal(maintenance.draining, false)
  const race = {
    ...plan,
    async apply(...args: Parameters<typeof plan.apply>) {
      sessions.set('late', { busy: true })
      await plan.apply(...args)
    }
  }
  await assert.rejects(upgradeCenter(race, request, wait), /升级保护/)
  assert.equal(maintenance.draining, false)
  assert.equal(installs(), 0)
})

test('并发升级不能解开其他维护任务的保护，退出或失联后到期释放', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const m = new Maintenance()
  assert.ok(m.begin('one'))
  assert.equal(m.begin('two'), false)
  assert.equal(m.cancel('two'), false)
  t.mock.timers.tick(29_999)
  assert.ok(m.draining)
  assert.ok(m.begin('one'))
  t.mock.timers.tick(30_000)
  assert.equal(m.draining, false)
  assert.equal(m.seal('one'), false)
  assert.ok(m.begin('two'))
  assert.ok(m.seal('two'))
  assert.equal(m.seal('two'), false)
  t.mock.timers.tick(300_000)
  assert.equal(m.draining, false)
})
