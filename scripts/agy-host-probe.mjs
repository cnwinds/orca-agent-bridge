// 隔离 Orca 宿主测试。仅用模拟的中心事件，不启动真实 agy 或访问中心账号。
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { NativeLease } from '../src/native/lease.ts'
import { probeNativeHost } from './native-host-probe.mjs'

const root = resolve(import.meta.dirname, '..')
const base = join(root, '.orca', 'host-lab')
await mkdir(base, { recursive: true })
const dir = await mkdtemp(join(base, 'agy-'))
const cwd = join(dir, 'demo')
const exe = join(dir, 'bridge.exe')
const mode = process.argv.includes('--ask') ? 'ask' : 'full-access'
const agyVersion = '1.6.3'
const model = 'gemini-helium'
const catalog = {
  data: [
    {
      model,
      displayName: 'Gemini Helium',
      isDefault: true,
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map((reasoningEffort) => ({
        reasoningEffort,
        description: ''
      })),
      defaultReasoningEffort: 'high'
    }
  ],
  model,
  effort: 'high'
}
const requests = []
let opened = 0
const lease = new NativeLease(dir, {
  workspace: cwd,
  model: '',
  catalog,
  agyVersion,
  fullAccess: mode === 'full-access',
  start: async (picked) => {
    opened++
    lease.ready(picked)
  },
  send: async (text, effort, picked) => {
    requests.push({ text, effort, picked })
    const command = { type: 'command', id: 'test-' + requests.length, text: 'Get-Date', cwd }
    lease.event({ ...command, status: 'inProgress' })
    lease.event({ ...command, status: 'completed', exitCode: 0, output: 'fixture-ok' })
    const answer = 'agy-probe-reply-' + requests.length
    lease.event({ type: 'delta', text: answer })
    lease.event({ type: 'complete', text: answer })
  },
  cancel: () => {},
  release: () => {},
  rejected: (message) => console.error(message)
})
try {
  await mkdir(cwd)
  execFileSync('go', ['build', '-trimpath', '-buildvcs=false', '-o', exe, './launcher/main.go'], {
    cwd: root,
    windowsHide: true
  })
  await lease.listen()
  assert.equal(
    execFileSync(exe, ['--orca-antigravity', '--version'], {
      encoding: 'utf8',
      windowsHide: true
    }).trim(),
    agyVersion
  )
  const { version, history } = await probeNativeHost({
    agent: 'antigravity',
    command: '"' + exe + '" --orca-antigravity',
    cwd,
    mode,
    nativeModel: model,
    prompt: 'first-probe',
    expected: 'agy-probe-reply-1',
    followup: { prompt: 'followup-probe', expected: 'agy-probe-reply-2' }
  })
  assert.equal(opened, 1)
  assert.equal(requests.length, 2)
  assert.ok(requests.every((r) => r.picked === model && r.effort === 'xhigh'))
  assert.equal(
    history.entries.filter((e) => e.kind === 'tool' && e.name === 'execute' && e.state === 'completed')
      .length,
    2
  )
  console.log({ version, mode, opened, messages: requests.length, model, effort: requests[0].effort })
} finally {
  lease.close()
  assert.equal(dirname(dir), base)
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 })
}
