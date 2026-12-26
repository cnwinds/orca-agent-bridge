// 只在已知的消息边界补足 Markdown 段落间隔，保留原文中的换行和代码缩进。
export function paragraphGap(before: string, after: string) {
  if (!before || !after) return ''
  if (/\n[ \t]*\r?\n[ \t]*$/.test(before) || /^[ \t]*\r?\n[ \t]*\r?\n/.test(after)) return ''
  const left = /\n[ \t]*$/.test(before)
  const right = /^[ \t]*\r?\n/.test(after)
  return left && right ? '' : left || right ? '\n' : '\n\n'
}
