import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { parsePatch, updateText } from '../src/agents/hooked/patch.ts'

test('解析多文件 add/update/delete 并应用多个 @@ 段', () => {
  const input = `*** Begin Patch
*** Add File: docs/new.txt
+hello
+world
*** Update File: src/app.ts
@@
   const a = 1
-  const b = 2
+  const b = 3
@@ function other() {
   return 1
-  return 2
+  return 3
*** Delete File: old.txt
*** End Patch`
  const patches = parsePatch(input)
  assert.equal(patches.length, 3)
  assert.deepEqual(patches[0], { kind: 'add', path: 'docs/new.txt', content: 'hello\nworld\n' })
  assert.deepEqual(patches[2], { kind: 'delete', path: 'old.txt' })
  const update = patches[1]
  assert.equal(update.kind, 'update')
  if (update.kind !== 'update') return
  assert.equal(update.path, 'src/app.ts')
  assert.equal(update.hunks.length, 2)
  assert.equal(update.hunks[0].context, undefined)
  assert.equal(update.hunks[1].context, 'function other() {')
  assert.deepEqual(update.hunks[0].lines, [
    { op: ' ', text: '  const a = 1' },
    { op: '-', text: '  const b = 2' },
    { op: '+', text: '  const b = 3' }
  ])
  const source = `function first() {
  const a = 1
  const b = 2
}
function other() {
  return 1
  return 2
}
`
  assert.equal(
    updateText(source, update),
    `function first() {
  const a = 1
  const b = 3
}
function other() {
  return 1
  return 3
}
`
  )
})

test('支持 CRLF 补丁输入并保留 CRLF 原文行尾', () => {
  const input = '*** Begin Patch\r\n*** Update File: a.txt\r\n@@\r\n-old\r\n+new\r\n*** End Patch\r\n'
  const [patch] = parsePatch(input)
  assert.equal(patch.kind, 'update')
  assert.equal(updateText('line1\r\nold\r\nline3\r\n', patch), 'line1\r\nnew\r\nline3\r\n')
  const addInput = '*** Begin Patch\r\n*** Add File: b.txt\r\n+one\r\n+two\r\n*** End Patch\r\n'
  assert.equal(parsePatch(addInput)[0].kind, 'add')
  assert.equal((parsePatch(addInput)[0] as { content: string }).content, 'one\ntwo\n')
})

test('@@ 上下文区分重复原文，缺少上下文时拒绝不唯一匹配', () => {
  const source = `function a() {
  return 1
}
function b() {
  return 1
}
`
  const contextual = parsePatch(`*** Begin Patch
*** Update File: x.ts
@@ function b() {
-  return 1
+  return 2
*** End Patch`)[0]
  assert.equal(
    updateText(source, contextual),
    `function a() {
  return 1
}
function b() {
  return 2
}
`
  )
  const ambiguous = parsePatch(`*** Begin Patch
*** Update File: x.ts
@@
-  return 1
+  return 2
*** End Patch`)[0]
  assert.throws(() => updateText(source, ambiguous), /不唯一|ambiguous/)
  const missingContext = parsePatch(`*** Begin Patch
*** Update File: x.ts
@@ function missing() {
-  return 1
+  return 2
*** End Patch`)[0]
  assert.throws(() => updateText(source, missingContext), /匹配失败|match failed/)
})

test('*** End of File 只匹配文件末尾', () => {
  const patch = parsePatch(`*** Begin Patch
*** Update File: a.txt
@@
-b
+c
*** End of File
*** End Patch`)[0]
  assert.equal(updateText('a\nb\n', patch), 'a\nc\n')
  assert.equal(updateText('a\nb', patch), 'a\nc')
  assert.throws(() => updateText('b\na\n', patch), /匹配失败|match failed/)
  const withContext = parsePatch(`*** Begin Patch
*** Update File: a.txt
@@ a
-b
+c
*** End of File
*** End Patch`)[0]
  assert.equal(updateText('a\nb\n', withContext), 'a\nc\n')
})

test('处理末尾空行、无末尾换行和空文件', () => {
  const add = parsePatch(`*** Begin Patch
*** Add File: a.txt
+one
+
+two

*** End Patch

`)[0]
  assert.deepEqual(add, { kind: 'add', path: 'a.txt', content: 'one\n\ntwo\n' })
  assert.equal(
    (parsePatch('*** Begin Patch\n*** Add File: empty\n*** End Patch')[0] as { content: string })
      .content,
    ''
  )
  assert.equal(
    (
      parsePatch('*** Begin Patch\n*** Add File: blank\n+\n*** End Patch')[0] as {
        content: string
      }
    ).content,
    '\n'
  )
  const update = parsePatch(`*** Begin Patch
*** Update File: a.txt
@@
-old
+new

*** End Patch`)[0]
  assert.equal(updateText('old\n\n', update), 'new\n\n')
  assert.equal(updateText('old', update), 'new')
  const append = parsePatch(`*** Begin Patch
*** Update File: a.txt
@@
 a
+b
*** End Patch`)[0]
  assert.equal(updateText('a', append), 'a\nb')
  assert.equal(updateText('a\n', append), 'a\nb\n')
})

test('保留行内空格与空行上下文', () => {
  const patch = parsePatch(`*** Begin Patch
*** Update File: a.txt
@@
 line
-  spaced\x20\x20
+  changed\x20\x20
\x20
 end
*** End Patch`)[0]
  const source = 'line\n  spaced  \n\nend\n'
  assert.equal(updateText(source, patch), 'line\n  changed  \n\nend\n')
})

test('拒绝移动操作并明确说明', () => {
  assert.throws(
    () =>
      parsePatch(`*** Begin Patch
*** Update File: old.txt
*** Move to: new.txt
@@
-a
+b
*** End Patch`),
    /Move to|移动|不支持/
  )
  assert.throws(
    () =>
      parsePatch(`*** Begin Patch
*** Move to: new.txt
*** End Patch`),
    /Move to|移动|不支持/
  )
})

test('updateText 仅接受 update 补丁', () => {
  const patches = parsePatch(`*** Begin Patch
*** Add File: a.txt
+x
*** Delete File: b.txt
*** End Patch`)
  assert.throws(() => updateText('', patches[0]), /仅接受 update|update/)
  assert.throws(() => updateText('', patches[1]), /仅接受 update|update/)
})

test('拒绝格式错误、匹配失败和不支持的头部', () => {
  assert.throws(() => parsePatch('not a patch'), /Begin Patch/)
  assert.deepEqual(parsePatch('*** Begin Patch\n*** End Patch'), [])
  assert.throws(() => parsePatch('*** Begin Patch\n*** Add File: a\n+x'), /End Patch/)
  assert.throws(() => parsePatch('*** Begin Patch\n*** End Patch\nextra'), /多余/)
  assert.throws(() => parsePatch('*** Begin Patch\n*** Unknown: a\n*** End Patch'), /不支持/)
  assert.throws(() => parsePatch('*** Begin Patch\n*** Add File: a\nbad\n*** End Patch'), /\+ 开头/)
  assert.throws(
    () => parsePatch('*** Begin Patch\n*** Update File: a\n@@\nbad\n*** End Patch'),
    /空格、- 或 \+/
  )
  assert.throws(
    () => parsePatch('*** Begin Patch\n*** Update File: a\n@@\n*** End Patch'),
    /缺少补丁内容/
  )
  assert.throws(
    () => parsePatch('*** Begin Patch\n*** Delete File: a\ncontent\n*** End Patch'),
    /不支持/
  )
  assert.throws(() => parsePatch('*** Begin Patch\n*** Add File:\n+x\n*** End Patch'), /路径不能为空/)
  const noOld = parsePatch(`*** Begin Patch
*** Update File: a
@@
+only-add
*** End Patch`)[0]
  assert.throws(() => updateText('a\n', noOld), /缺少可用于匹配/)
  assert.throws(
    () =>
      parsePatch(`*** Begin Patch
*** Update File: a
@@
-a
+b
*** End of File
extra
*** End Patch`),
    /End of File|多余/
  )
})

test('兼容 heredoc 包装', () => {
  const patch = parsePatch(`cat <<'EOF'
*** Begin Patch
*** Add File: a.txt
+x
*** End Patch
EOF
`)[0]
  assert.deepEqual(patch, { kind: 'add', path: 'a.txt', content: 'x\n' })
})
