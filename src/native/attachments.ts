import { closeSync, lstatSync, openSync, readSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import type { Image } from '../core/input.ts'

// Orca 把拖入或粘贴的文件存进自己的附件目录，消息里只留下 @"路径"。
// 只读取这个目录里的文件。用户手写的其他路径原样保留，由模型用工作机的工具处理。
const stored =
  /[\\/]agent-session-attachments[\\/][0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}[\\/][^\\/]+$/i
const token = /@"((?:\\"|[^"])*)"|@'([^']*)'|@(\S+)/g
const maxBytes = 2 * 1024 * 1024
const maxImage = 32 * 1024 * 1024

export function attachedPaths(message: string) {
  const paths = new Set<string>()
  for (const [, double, single, bare] of message.matchAll(token)) {
    const path = double?.replace(/\\"/g, '"') ?? single ?? bare
    if (isAbsolute(path) && stored.test(path)) paths.add(path)
  }
  return [...paths].slice(0, 20)
}

function imageType(data: Buffer) {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg'
  if (/^GIF8[79]a/.test(data.subarray(0, 6).toString('latin1'))) return 'image/gif'
  if (/^RIFF[^]{4}WEBP/.test(data.subarray(0, 12).toString('latin1'))) return 'image/webp'
}

function decode(data: Buffer, partial: boolean) {
  const bom = data.subarray(0, 2).toString('hex')
  if (bom === 'fffe') return new TextDecoder('utf-16le').decode(data)
  if (bom === 'feff') return new TextDecoder('utf-16be').decode(data)
  if (data.includes(0) || data.subarray(0, 5).toString('latin1') === '%PDF-') return
  // 中文 Windows 上的旧文本常用 GBK。截断处可能停在半个字符，不能当作编码错误。
  for (const encoding of ['utf-8', 'gb18030']) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(data, { stream: partial })
    } catch {
      /* 换下一种编码。 */
    }
  }
}

function load(path: string) {
  const info = lstatSync(path)
  if (!info.isFile()) throw Error()
  const file = openSync(path, 'r')
  try {
    const head = Buffer.alloc(Math.min(info.size, 16))
    readSync(file, head, 0, head.length, 0)
    const image = imageType(head)
    const data = Buffer.alloc(Math.min(info.size, image ? maxImage : maxBytes))
    const read = readSync(file, data, 0, data.length, 0)
    return { size: info.size, image, data: data.subarray(0, read) }
  } finally {
    closeSync(file)
  }
}

// 返回要附在消息后面的内容。文本直接带上，图片另行发送，其余只说明位置，由模型在工作机上打开。
export function readAttachments(
  message: string,
  room: number,
  viewable = true
): { text: string; images: Image[] } {
  const images: Image[] = []
  const notes: string[] = []
  for (const path of attachedPaths(message)) {
    const head = '<attached_file name=' + JSON.stringify(basename(path))
    const at = ' path=' + JSON.stringify(path)
    let note: string
    try {
      const { size, image, data } = load(path)
      if (image && viewable && size <= maxImage) {
        images.push({ mimeType: image, data: data.toString('base64') })
        continue
      }
      const text = image ? undefined : decode(data, size > data.length)
      if (image)
        note = `${head}${at} type="${image}">Image file. It cannot be shown to you.</attached_file>`
      else if (text === undefined)
        note = `${head}${at} bytes="${size}">Binary file on the workstation. Open it there if needed.</attached_file>`
      else {
        const space = Math.max(0, room - head.length - at.length - 200)
        const cut = text.length > space || size > data.length
        note =
          `${head}${at}>\n${text.slice(0, space)}\n` +
          (cut ? '[Truncated. Read the rest from the path above.]\n' : '') +
          '</attached_file>'
      }
    } catch {
      note = `${head}>The file could not be read.</attached_file>`
    }
    if (note.length > room) continue
    room -= note.length + 2
    notes.push(note)
  }
  return { text: notes.length ? '\n\n' + notes.join('\n\n') : '', images }
}
