import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { assertReadFailed, faults } from './profile-faults.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { discoverPiProfiles } from '../src/agents/pi-profiles.ts'
import type { Profile } from '../src/agents/types.ts'

function fixture(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi profiles-')))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 6 }))
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    PATH: '',
    PI_CODING_AGENT_DIR: join(home, 'unselected')
  }
  const dir = (...parts: string[]) => {
    const path = join(home, ...parts)
    mkdirSync(path, { recursive: true })
    return path
  }
  const list = () => discoverPiProfiles(env)
  const profiles = dir('.pi', 'profiles')
  function run(profile: Profile, model = 'fixture-only/shared') {
    return profile.adapter.run({
      model,
      cwd: dir('sessions', profile.label),
      prompt: 'local mock',
      signal: new AbortController().signal
    })
  }
  return { home, dir, profiles, list, run }
}

test('Pi 仅发现有配置的本机目录，不读取文件内容或跟随链接', (t) => {
  const { home, dir, profiles, list } = fixture(t)
  const agent = dir('.pi', 'agent')
  writeFileSync(join(agent, 'settings.json'), '{}')
  assert.deepEqual(list(), [])
  writeFileSync(join(agent, 'auth.json'), '测试占位，发现阶段不解析')
  const local = dir('.pi', 'profiles', 'work_2-x')
  writeFileSync(join(local, 'models.json'), '{}')
  const elsewhere = dir('unselected')
  writeFileSync(join(elsewhere, 'auth.json'), '{}')
  symlinkSync(elsewhere, join(profiles, 'redirect'), 'junction')
  for (const name of ['.hidden', '-flag', 'with space', 'x'.repeat(33)])
    writeFileSync(join(dir('.pi', 'profiles', name), 'auth.json'), '{}')
  const found = list()
  assert.deepEqual(
    found.map((p) => p.label),
    ['默认', 'work_2-x']
  )
  assert.equal(new Set(found.map((p) => p.id)).size, 2)
  assert.deepEqual(
    list().map((p) => p.id),
    found.map((p) => p.id)
  )
  assert.deepEqual(
    discoverPiProfiles({ HOME: home }).map((p) => p.id),
    found.map((p) => p.id)
  )
  assert.deepEqual(discoverPiProfiles({ HOME: 'relative' }), [])
  assert.deepEqual(discoverPiProfiles({ HOME: '\\\\network\\share' }), [])
  renameSync(profiles, join(home, 'saved'))
  symlinkSync(join(home, 'saved'), profiles, 'junction')
  assert.deepEqual(
    list().map((p) => p.label),
    ['默认']
  )
})

test('Pi 配置文件丢失、换成链接或目录被替换时，旧适配器不能回退到默认登录', async (t) => {
  const { home, dir, list, run } = fixture(t)
  writeFileSync(join(dir('.pi', 'agent'), 'models.json'), '{}')
  const custom = () => dir('.pi', 'profiles', 'work')
  const path = custom()
  const auth = join(path, 'auth.json')
  writeFileSync(auth, '{}')
  writeFileSync(join(path, 'models.json'), '{}')
  const old = list()[1]
  const rejected = async () => {
    await assert.rejects(old.adapter.models(), /Pi 配置已变化/)
    await assert.rejects(run(old), /Pi 配置已变化/)
  }
  unlinkSync(auth)
  await rejected()
  writeFileSync(auth, '{}')
  assert.equal(list()[1].id, old.id)
  for (const name of ['auth.json', 'models.json', 'settings.json']) {
    const file = join(path, name)
    if (name === 'settings.json') writeFileSync(file, '{}')
    const link = join(home, name)
    linkSync(file, link)
    assert.equal(list().length, 1)
    await rejected()
    unlinkSync(link)
  }
  renameSync(path, join(home, 'old'))
  writeFileSync(join(custom(), 'auth.json'), '{}')
  writeFileSync(join(path, 'models.json'), '{}')
  assert.notEqual(list()[1].id, old.id)
  await rejected()
})

test('真实 Pi 按配置隔离同名服务的模型和并发请求，显式目录优先于环境', { timeout: 30000 }, async (t) => {
  const { dir, list, run } = fixture(t)
  const calls: string[] = []
  const server = createServer(async (req, res) => {
    const route = req.url?.split('/')[1] ?? ''
    let body = ''
    for await (const bytes of req) body += bytes
    const { model } = JSON.parse(body)
    calls.push(route + '/' + model)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const done of [false, true]) {
      const chunk = {
        id: 'mock',
        object: 'chat.completion.chunk',
        created: 1,
        model,
        choices: [
          {
            index: 0,
            delta: done ? {} : { role: 'assistant', content: route },
            finish_reason: done ? 'stop' : null
          }
        ]
      }
      res.write('data: ' + JSON.stringify(chunk) + '\n\n')
    }
    res.end('data: [DONE]\n\n')
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const { port } = address
  function configure(path: string, name: string) {
    const provider = {
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:' + port + '/' + name + '/v1',
      models: [{ id: 'shared' }, { id: name }]
    }
    writeFileSync(join(path, 'models.json'), JSON.stringify({ providers: { 'fixture-only': provider } }))
    writeFileSync(
      join(path, 'auth.json'),
      JSON.stringify({ 'fixture-only': { type: 'api_key', key: 'STUB_' + name } })
    )
    writeFileSync(
      join(path, 'settings.json'),
      JSON.stringify({ defaultProvider: 'fixture-only', defaultModel: name })
    )
  }
  configure(dir('.pi', 'agent'), 'first')
  configure(dir('.pi', 'profiles', 'work'), 'second')
  configure(dir('unselected'), 'ignored')
  const profiles = list()
  assert.equal(profiles.length, 2)
  const catalogs = await Promise.all(profiles.map((p) => p.adapter.models())).catch((e) => {
    if (!String(e.message).includes('中心未找到已验证的 Pi')) throw e
    t.skip('环境中没有已验证的全局 Pi CLI')
  })
  if (!catalogs) return
  assert.deepEqual(
    catalogs.map((c) => c.model),
    ['fixture-only/first', 'fixture-only/second']
  )
  for (const c of catalogs)
    assert.deepEqual(c.data.map((m) => m.model).sort(), [c.model, 'fixture-only/shared'])
  assert.doesNotMatch(JSON.stringify(catalogs), /127\.0\.0\.1|STUB_|baseUrl/)
  assert.deepEqual(calls, [])
  assert.deepEqual(await Promise.all(profiles.map((p) => run(p))), ['first', 'second'])
  assert.deepEqual(calls.sort(), ['first/shared', 'second/shared'])
  // 默认配置仍然有效。删除第二个目录的模拟登录后，重新发现也不能借用默认登录。
  unlinkSync(join(dir('.pi', 'profiles', 'work'), 'auth.json'))
  await assert.rejects(list()[1].adapter.models(), /中心没有可用 Pi 模型/)
  assert.equal(calls.length, 2)
})

test('Pi 配置目录缺失或没有符合要求的配置时返回空列表', (t) => {
  const { home, dir, list } = fixture(t)
  assert.deepEqual(list(), [])
  const emptyHome = dir('empty-home')
  assert.deepEqual(discoverPiProfiles({ HOME: emptyHome }), [])
  assert.deepEqual(discoverPiProfiles({ HOME: join(home, 'absent') }), [])
  writeFileSync(join(dir('.pi', 'agent'), 'settings.json'), '{}')
  assert.deepEqual(list(), [])
})

test('Pi 目录枚举或关键元数据访问失败且无可用配置时报告故障', (t) => {
  const { home, dir, profiles, list } = fixture(t)
  for (const [method, target, code] of [
    ['lstatSync', home, 'EACCES'],
    ['lstatSync', join(home, '.pi'), 'EPERM'],
    ['lstatSync', profiles, 'EIO'],
    ['realpathSync', home, 'EACCES'],
    ['readdirSync', profiles, 'EIO']
  ] as const) {
    const restore = faults(t, [{ method, match: (path) => path === target, code }])
    assertReadFailed(list, home)
    restore()
  }
  const work = dir('.pi', 'profiles', 'work')
  const auth = join(work, 'auth.json')
  writeFileSync(auth, '{}')
  for (const [method, code] of [
    ['lstatSync', 'EACCES'],
    ['realpathSync', 'EIO']
  ] as const) {
    const restore = faults(t, [{ method, match: (path) => path === auth, code }])
    assertReadFailed(list, home)
    restore()
  }
})

test('Pi 部分配置可读时保留已有配置', (t) => {
  const { dir, profiles, list } = fixture(t)
  const agent = dir('.pi', 'agent')
  writeFileSync(join(agent, 'auth.json'), '{}')
  let restore = faults(t, [
    { method: 'readdirSync', match: (path) => path === profiles, code: 'EACCES' }
  ])
  assert.deepEqual(
    list().map((p) => p.label),
    ['默认']
  )
  restore()
  restore = faults(t, [{ method: 'lstatSync', match: (path) => path === agent, code: 'EIO' }])
  const work = dir('.pi', 'profiles', 'work')
  writeFileSync(join(work, 'auth.json'), '{}')
  assert.deepEqual(
    list().map((p) => p.label),
    ['work']
  )
  restore()
  const other = dir('.pi', 'profiles', 'other')
  writeFileSync(join(other, 'auth.json'), '{}')
  restore = faults(t, [{ method: 'lstatSync', match: (path) => path === work, code: 'EACCES' }])
  assert.deepEqual(
    list().map((p) => p.label),
    ['默认', 'other']
  )
  restore()
})

test('Pi 运行中复核读取失败时严格判定失效并关闭权限', async (t) => {
  const { dir, list, run } = fixture(t)
  const agent = dir('.pi', 'agent')
  const auth = join(agent, 'auth.json')
  writeFileSync(auth, '{}')
  const [profile] = list()
  assert.ok(profile)
  faults(t, [{ method: 'lstatSync', match: (path) => path === auth, code: 'EACCES' }])
  await assert.rejects(profile.adapter.models(), /Pi 配置已变化/)
  await assert.rejects(run(profile), /Pi 配置已变化/)
})
