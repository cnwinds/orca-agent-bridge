import { realpathSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

// 只读取模拟宿主的工作区、偏好及密钥，不连接任何中心或登录账号。
test('打包后的插件识别本地项目，拒绝远程工作区并通知面板', async () => {
  const path = realpathSync.native(process.cwd())
  const context = { workspaceId: 'a', displayName: '项目', branch: '', terminals: [] }
  const project = { id: 'a', kind: 'folder', name: '项目', path, branch: null, hostId: 'local' }
  const host = mockHost({
    results: {
      'workspace.readContext': context,
      'workspace.list': { workspaces: [project], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const s = await worker.request('bridge.state')
    assert.deepEqual(s.workspace, { id: 'a', name: '项目', path })
    assert.equal(s.client.saved, false)
    assert.equal(s.host.running, false)
    assert.equal(s.chat.status, 'idle')
    host.respond('workspace.list', {
      workspaces: [{ ...project, hostId: 'ssh:remote' }],
      truncated: false
    })
    await worker.emit('workspace.changed', { context })
    // 状态更新会被合并后推送，等到一个合并周期结束。
    await wait(150)
    const post = worker.posts.at(-1)
    assert.equal(post?.event, 'bridge.changed')
    const snapshot = post?.payload as typeof s
    assert.ok(snapshot.rev > s.rev)
    assert.equal(snapshot.workspace, null)
    assert.equal((await worker.request('bridge.state')).workspace, null)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('插件不向面板泄露配对密钥，移除中心后清理本机记录', async () => {
  const key = 'fixture-pair-private'
  const host = mockHost({
    results: { 'workspace.readContext': null },
    storage: { preferences: { name: '工作机', host: '我的中心', auto: false } },
    secrets: { pair: key }
  })
  const worker = await mountWorker(main, { host })
  try {
    const s = await worker.request('bridge.state')
    assert.equal(s.name, '工作机')
    assert.equal(s.client.host, '我的中心')
    assert.equal(s.client.saved, true)
    assert.ok(!JSON.stringify(s).includes(key))
    const rejected = await worker.request('bridge.act', {
      type: 'approve',
      id: 'offline',
      accept: false
    })
    assert.ok(rejected.error)
    assert.ok(!('messages' in rejected.chat))
    const cleared = await worker.request('bridge.act', { type: 'forget' })
    assert.equal(cleared.error, '')
    assert.equal(cleared.client.saved, false)
    assert.equal(cleared.client.host, '')
    assert.deepEqual(host.data().secrets, {})
    assert.ok(!JSON.stringify(host.data().storage).includes(key))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})
