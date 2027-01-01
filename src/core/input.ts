// 一条消息里除正文以外的内容，以及两端共用的限额。
export type Image = { mimeType: string; data: string }
export type Extra = {
  images?: Image[]
  // 仅对声明支持的工作机发送本轮响应状态。
  responseWait?: boolean
  // 恢复会话时补充的早先对话。单独传送，便于各服务放到合适的位置。
  context?: string
}

// 0.14 及更早的中心只接受 24000 字符的纯文本。
export const legacyTextLimit = 24000
export const textLimit = 400000
export const contextLimit = 96 * 1024
// 按 base64 长度计算。单张不超过一帧，总量不超过配对通道允许的积压。
export const imageLimit = { count: 20, each: 4.5 * 1024 * 1024, total: 12 * 1024 * 1024 }

const types = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

export function isImage(value: unknown): value is Image {
  if (!value || typeof value !== 'object') return false
  const { mimeType, data } = value as Record<string, unknown>
  return (
    typeof mimeType === 'string' &&
    types.includes(mimeType) &&
    typeof data === 'string' &&
    data.length > 0 &&
    data.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(data)
  )
}

export const imageSize = (images: readonly Image[]) =>
  images.reduce((sum, { data }) => sum + data.length, 0)

// 插话连同轮次一次提交，不能和其他请求的分帧图片混用。超出单帧预算的消息留给普通发送。
export function fitsSteer(text: string, images: readonly Image[]) {
  return (
    text.length <= textLimit && Buffer.byteLength(JSON.stringify({ text, images })) <= 7 * 1024 * 1024
  )
}

export function fits(images: readonly Image[]) {
  return (
    images.length <= imageLimit.count &&
    images.every(({ data }) => data.length <= imageLimit.each) &&
    imageSize(images) <= imageLimit.total
  )
}

export const dataUrl = ({ mimeType, data }: Image) => 'data:' + mimeType + ';base64,' + data

export function withContext(text: string, context?: string) {
  return context ? context + '\n\nCurrent message:\n' + text : text
}
