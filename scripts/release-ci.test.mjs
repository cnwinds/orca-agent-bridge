import test from 'node:test'
import assert from 'node:assert/strict'
import { buildVersion, planRelease } from './release-version.mjs'

test('只接受正式发布标签，拒绝无效格式和可能注入命令的内容', () => {
  for (const ref of [
    'main',
    'v0.9.2',
    'release-1.0',
    'release-01.0.0',
    'release-1.0.0-beta',
    'release-1.0.0;echo',
    'release-1.0.0\n',
    'release-1.0.123456789'
  ])
    assert.throws(() => planRelease(ref, []))
})

test('发布版本由标签指定，重跑识别现有安装标签，已有更高版本时拒绝', () => {
  assert.deepEqual(planRelease('release-0.10.0', ['release-0.10.0', 'v0.9.9']), {
    version: '0.10.0',
    tag: 'v0.10.0',
    existing: false
  })
  assert.equal(planRelease('release-1.0.0', ['v1.0.0']).existing, true)
  assert.throws(() => planRelease('release-0.9.9', ['v0.10.0']))
  assert.equal(buildVersion('0.9.1'), '0.9.1')
  assert.equal(buildVersion('0.9.1', '0.9.2'), '0.9.2')
  assert.throws(() => buildVersion('0.9.1', '0.9.0'))
  assert.throws(() => buildVersion('0.9.1', 'v0.9.2'))
})
