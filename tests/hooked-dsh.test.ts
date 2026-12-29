import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup, model, secret } from './dsh-fixture.ts'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { existsSync } from 'node:fs'

test(
  'DSH 原生进程经过握手和工作机，工具结果可回读，中心路径不进入请求',
  { timeout: 90000 },
  async (t) => {
    const f = await setup(t)
    if (!f) return
    assert.equal(f.catalog.toolMode, 'native', '当前 DSH 构建未通过整组校验或缺少原生运行环境')
    const calls: string[] = []
    const workspace = 'W:\\fixture'
    const chat = await f.agent.open!({
      model,
      workspace,
      windows: true,
      lost() {},
      async tool(name) {
        calls.push(name)
        const content = 'SAMPLE_CONTENT'
        return JSON.stringify({
          content,
          totalLines: 1,
          sha256: createHash('sha256').update(content).digest('hex'),
          size: content.length,
          truncated: false
        })
      }
    })
    t.after(() => chat.close())
    let text = ''
    await chat.send({
      model,
      signal: AbortSignal.timeout(30000),
      text: 'unsolicited-tool',
      delta: (part) => {
        text += part
      }
    })
    assert.deepEqual(calls, ['fs.read'])
    assert.equal(text, '中文内容\n第二行')
    assert.ok(f.executes.some((r) => r.body.includes('SAMPLE_CONTENT')))
    for (const r of f.executes) {
      assert.ok(!r.body.includes(secret))
      assert.ok(!r.body.includes('bridge-session-'))
      assert.equal((r.parsed.sysInfo as { workspacePath: string }).workspacePath, workspace)
    }
    assert.ok(!existsSync(join(f.cwd, 'pwned.txt')))
  }
)
