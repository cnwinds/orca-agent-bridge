import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { within } from './platform.ts'
import type { CodexEvent } from './api.ts'

type Edit = Extract<CodexEvent, { type: 'edit' }>
const control = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/
const special =
  /^(\.|con(?:\.|$)|prn(?:\.|$)|aux(?:\.|$)|nul(?:\.|$)|(?:com|lpt)\d(?:\.|$))|[. ]$|[:*?"<>|\r\n\t]|(?:^|\.)(?:pem|key|pfx|p12|kdbx|keystore|crt)$|^(?:auth|credentials?|secrets?|token)(?:\.|$)|^id_(?:rsa|ed25519)/i
export function ordinaryPart(part: string) {
  return !!part && part.trim() === part && !control.test(part) && !special.test(part)
}

export const editSizeLimit = 1024 * 1024
export class PreviewLimit extends Error {}

export function fitsEdit(before: string, after: string, elevated: boolean) {
  return elevated
    ? Buffer.byteLength(before) <= editSizeLimit && Buffer.byteLength(after) <= editSizeLimit
    : before.length <= 3000 && after.length <= 3000
}

export function prepareEdit(root: string, request: Edit, elevated = false) {
  const { path, before, after } = request
  if (
    !path ||
    typeof path !== 'string' ||
    path.length > 512 ||
    typeof before !== 'string' ||
    !after ||
    typeof after !== 'string' ||
    before === after
  )
    throw Error('请提供有效的路径、原文和非空替换内容。')
  if (!fitsEdit(before, after, elevated)) {
    if (!elevated) throw new PreviewLimit('逐次审批时原文和新文各限 3000 字符。')
    throw Error('原文和新文各限 1 MiB。')
  }
  if (
    control.test(path + before + after) ||
    [path, before, after].some((v) => Buffer.from(v).toString() !== v)
  )
    throw Error('请提供可显示的 UTF-8 文本差异。')
  const parts = path.split(/[\\/]/)
  if (!parts.every(ordinaryPart)) throw Error('请使用项目内的普通文本文件。')
  const file = join(root, ...parts)
  function inspect() {
    if (realpathSync.native(root) !== root) throw Error('原工作区路径已变化。')
    let current = root
    for (const part of parts) {
      current = join(current, part)
      const stat = lstatSync(current, { throwIfNoEntry: false })
      if (!stat && current === file && !before) return undefined
      if (!stat || stat.isSymbolicLink() || !within(root, realpathSync.native(current)))
        throw Error('路径不存在、包含链接或已离开工作区。')
      if (current === file) {
        if (!before) throw Error('同名文件已经存在，拒绝覆盖。')
        if (!stat.isFile() || stat.size > editSizeLimit || stat.nlink !== 1 || !(stat.mode & 0o200))
          throw Error('仅允许修改可写、无硬链接、1 MiB 内的普通文件。')
        const data = readFileSync(current)
        const text = data.toString('utf8')
        if (text.includes('\0') || !Buffer.from(text).equals(data)) throw Error('仅支持 UTF-8 文本。')
        return { text, mode: stat.mode & 0o777, ino: stat.ino, dev: stat.dev }
      } else if (!stat.isDirectory()) throw Error('上级目录不可用。')
    }
    throw Error('无效的工作区路径。')
  }
  const old = inspect()
  const text = old?.text ?? ''
  const index = text.indexOf(before)
  if (before && (index === -1 || text.lastIndexOf(before) !== index))
    throw Error('原文需在目标文件中唯一匹配。')
  if (before && text === before && !elevated) throw new PreviewLimit('逐次审批不能覆盖整个已有文件。')
  const next = text.slice(0, index) + after + text.slice(index + before.length)
  if (Buffer.byteLength(next) > editSizeLimit) throw Error('修改后的文件超过 1 MiB。')
  const line = text.slice(0, index).split('\n').length
  const preview = before
    ? '修改 ' + path + ' · 第 ' + line + ' 行\n\n原文\n' + before + '\n\n改为\n' + after
    : '新建 ' + path + '\n\n' + after
  let used = false
  return {
    preview,
    apply() {
      if (used) throw Error('该修改请求已处理。')
      used = true
      const now = inspect()
      if (!now) {
        if (old) throw Error('原文件已不存在。')
        writeFileSync(file, next, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        return
      }
      if (
        !old ||
        old.ino !== now.ino ||
        old.dev !== now.dev ||
        old.text !== now.text ||
        old.mode !== now.mode
      )
        throw Error('等待确认时文件已改变，请重新生成修改。')
      const staging = join(dirname(file), '.device-edit-' + randomUUID())
      writeFileSync(staging, next, { encoding: 'utf8', flag: 'wx', mode: now.mode })
      try {
        renameSync(staging, file)
      } catch (error) {
        try {
          unlinkSync(staging)
        } catch {}
        throw error
      }
    }
  }
}
