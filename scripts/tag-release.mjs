// Orca 按版本标签根目录安装。只为已验签的发行包创建本地标签，保留源码分支和工作区。
import { buildVersion } from './release-version.mjs'
import { bundlePanel } from './panel-bundle.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { files, readRelease, verifyRelease } from '../src/update/release.ts'

const root = dirname(import.meta.dirname)
function git(args, input) {
  return execFileSync('git', args, { cwd: root, input, windowsHide: true, maxBuffer: 10 * 1024 * 1024 })
}
function text(args, input) {
  return git(args, input).toString('utf8').trim()
}

const data = readRelease(join(root, 'dist/device-bridge'))
const version = verifyRelease(data)
const tag = 'v' + version
for (const name of ['package.json', 'orca-plugin.json'])
  assert.equal(
    buildVersion(
      JSON.parse(readFileSync(join(root, name), 'utf8')).version,
      process.env.ORCA_RELEASE_VERSION
    ),
    version,
    name + ' 版本不符'
  )
assert.ok((await bundlePanel(root)).equals(data.get('src/panel.tsx')), 'src/panel.tsx 与发布包不符')
assert.ok(
  readFileSync(join(root, 'src/protocol.ts')).equals(data.get('src/protocol.ts')),
  'src/protocol.ts 与发布包不符'
)
assert.equal(text(['status', '--porcelain']), '', '请先提交源码')
assert.equal(text(['tag', '--list', tag]), '', '本地标签已存在，请勿覆盖正式版本')
const source = text(['rev-parse', 'HEAD'])

// 直接写原始字节，避免平台换行设置改变签名。发行包不含源码仓库的其他文件。
function tree(prefix = '') {
  const entries = []
  const folders = new Set()
  for (const path of files) {
    if (!path.startsWith(prefix)) continue
    const name = path.slice(prefix.length)
    if (name.includes('/')) {
      folders.add(name.split('/')[0])
      continue
    }
    const blob = text(['hash-object', '-w', '--stdin'], data.get(path))
    const mode = path.startsWith('launchers/') && !path.endsWith('.exe') ? '100755' : '100644'
    entries.push(mode + ' blob ' + blob + '\t' + name)
  }
  for (const dir of folders) entries.push('040000 tree ' + tree(prefix + dir + '/') + '\t' + dir)
  return text(['mktree'], entries.join('\n') + '\n')
}
const release = text([
  'commit-tree',
  tree(),
  '-p',
  source,
  '-m',
  'Orca Agent Bridge ' + tag + ' 签名安装包'
])
const names = text(['ls-tree', '-r', '--name-only', release]).split('\n')
assert.deepEqual(names.sort(), [...files].sort())
const copy = new Map(files.map((path) => [path, git(['cat-file', 'blob', release + ':' + path])]))
assert.equal(verifyRelease(copy), version)
git(['tag', tag, release])
console.log('已创建本地安装标签', tag, release, '源码', source)
console.log('核对后发布', 'git push origin refs/tags/' + tag)
