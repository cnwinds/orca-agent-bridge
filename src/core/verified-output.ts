import { createHash } from 'node:crypto'

// Windows 的受限执行器可能在分配输出序号之前丢失整块数据。
// 保留启动器发出的末尾 40 字节，验证长度和摘要后才能提交结果。
export class VerifiedOutput {
  private trailer = Buffer.alloc(0)
  private size = 0
  private readonly hash = createHash('sha256')

  push(chunk: Buffer) {
    const bytes = Buffer.concat([this.trailer, chunk])
    const end = Math.max(0, bytes.length - 40)
    this.trailer = Buffer.from(bytes.subarray(end))
    const content = bytes.subarray(0, end)
    this.hash.update(content)
    this.size += content.length
    return content
  }

  verify() {
    return (
      this.trailer.length === 40 &&
      this.trailer.readBigUInt64LE(0) === BigInt(this.size) &&
      this.hash.digest().equals(this.trailer.subarray(8))
    )
  }
}
