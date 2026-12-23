import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { files, verifyRelease } from '../src/update/release.ts'
import { planRelease } from './release-version.mjs'

const git = (...args) => execFileSync('git', args, { maxBuffer: 10 * 1024 * 1024 })
const text = (...args) =>
  git(...args)
    .toString('utf8')
    .trim()
const { version, tag, existing } = planRelease(
  process.env.GITHUB_REF_NAME || '',
  text('tag', '-l', 'v*').split('\n')
)
const source = text('rev-parse', 'HEAD')
assert.equal(source, text('rev-parse', 'refs/tags/release-' + version + '^{commit}'))
git('merge-base', '--is-ancestor', source, 'refs/remotes/origin/main')
if (process.argv[2] === 'plan') {
  console.log('源码提交', source, '安装标签', tag, existing ? '复核已发布的插件' : '新建安装包')
  appendFileSync(process.env.GITHUB_OUTPUT, 'version=' + version + '\nexisting=' + existing + '\n')
} else if (process.argv[2] === 'restore' && existing) {
  // 发版重试复用已推送的安装标签。首次接入前，0.9.1 已用相同格式手工发布。
  const commit = text('rev-parse', 'refs/tags/' + tag + '^{commit}')
  if (tag !== 'v0.9.1' || commit !== 'b61a8db52b44234780e80dd844ed7abd9801d86a')
    assert.equal(text('rev-parse', commit + '^'), source, '现有安装标签来自不同源码，拒绝覆盖')
  assert.deepEqual(text('ls-tree', '-r', '--name-only', commit).split('\n').sort(), [...files].sort())
  const data = new Map(files.map((file) => [file, git('cat-file', 'blob', commit + ':' + file)]))
  assert.equal(verifyRelease(data), version)
  for (const [file, bytes] of data) writeFileSync(join('dist/device-bridge', file), bytes)
  console.log('已还原签名安装包', tag, commit)
} else throw Error('未知发布操作或缺少原标签')
