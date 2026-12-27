import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { VerifiedOutput } from '../src/core/verified-output.ts'

function wire(raw: Buffer) {
  const size = Buffer.alloc(8)
  size.writeBigUInt64LE(BigInt(raw.length))
  return Buffer.concat([raw, size, createHash('sha256').update(raw).digest()])
}

test('任意分块的输出均可还原，校验尾不会混入结果', () => {
  for (const raw of [Buffer.alloc(0), Buffer.from('甲\0乙🌟'.repeat(400))]) {
    const input = wire(raw)
    for (const width of [1, 7, 39, 40, 41, 255, 8192]) {
      const verify = new VerifiedOutput()
      const content = []
      for (let i = 0; i < input.length; i += width)
        content.push(verify.push(input.subarray(i, i + width)))
      assert.ok(verify.verify())
      assert.deepEqual(Buffer.concat(content), raw)
    }
  }
})

test('中间丢块、同长替换、重复块和截断尾部一律拒绝', () => {
  const raw = Buffer.from('abcdefghij'.repeat(8192))
  const data = wire(raw)
  for (const cut of [
    Buffer.concat([data.subarray(0, 128), data.subarray(384)]),
    Buffer.concat([Buffer.of(0), data.subarray(1)]),
    Buffer.concat([raw, data]),
    data.subarray(0, -1),
    raw,
    Buffer.alloc(0)
  ]) {
    const verify = new VerifiedOutput()
    verify.push(cut)
    assert.equal(verify.verify(), false)
  }
})
