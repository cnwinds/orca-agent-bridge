// 部分模型会把自己训练时的工具标记当作正文输出，供应商也不一定负责转换。
// 这里只识别并拦下这类文本，供会话要求模型重新调用。任何情况下都不从中解析或执行操作。
const literals = [
  '<｜',
  '<|',
  '<tool_call',
  '<function_call',
  '<function=',
  '<invoke',
  '<' + 'antml:',
  '[TOOL_CALL'
]
const call =
  /\bname\s*=\s*["']|"(?:name|arguments|parameters)"\s*:|<arg_key>|\bfunctions\.|\b(?:list_files|read_file|write_file|run_command|bash|shell)\b/
const fence = /^\s*(?:```|~~~)/

// 行内代码里的标记属于讲解，不算泄漏。
function quoted(line: string, index: number) {
  let ticks = 0
  for (let i = 0; i < index; i++) if (line[i] === '`') ticks++
  return ticks % 2 === 1
}

function find(line: string) {
  let first = -1
  for (const literal of literals) {
    let i = line.indexOf(literal)
    while (i >= 0 && quoted(line, i)) i = line.indexOf(literal, i + 1)
    if (i >= 0 && (first < 0 || i < first)) first = i
  }
  return first
}

// 标记可能被拆进两个增量，行尾的半截标记也先留住。
function partial(line: string) {
  for (let size = Math.min(line.length, 15); size > 0; size--) {
    const tail = line.slice(-size)
    if (literals.some((s) => s.startsWith(tail)) && !quoted(line, line.length - size))
      return line.length - size
  }
  return -1
}

export class LeakGuard {
  private fenced = false
  private line = ''
  private sent = 0
  private held = ''

  // 返回可以立即显示的正文。可疑标记出现后全部留到本次回复结束再判断。
  push(text: string): string {
    if (this.held) {
      this.held += text
      return ''
    }
    let out = ''
    for (let i = 0; i < text.length;) {
      const nl = text.indexOf('\n', i)
      const end = nl < 0 ? text.length : nl + 1
      this.line += text.slice(i, end)
      i = end
      const at = this.fenced ? -1 : find(this.line)
      if (at >= 0) {
        out += this.line.slice(this.sent, at)
        this.held = this.line.slice(at) + text.slice(i)
        return out
      }
      const keep = nl < 0 && !this.fenced ? partial(this.line) : -1
      const stop = keep < 0 ? this.line.length : Math.max(keep, this.sent)
      out += this.line.slice(this.sent, stop)
      this.sent = stop
      if (nl >= 0) {
        if (fence.test(this.line)) this.fenced = !this.fenced
        this.line = ''
        this.sent = 0
      }
    }
    return out
  }

  end(): { rest: string; leaked: boolean } {
    const rest = this.held || this.line.slice(this.sent)
    const leaked = !!this.held && call.test(this.held)
    this.fenced = false
    this.held = this.line = ''
    this.sent = 0
    return { rest: leaked ? '' : rest, leaked }
  }
}

export function leaked(text: string): boolean {
  const guard = new LeakGuard()
  guard.push(text)
  if (guard.end().leaked) return true
  // 有的模型只输出函数调用的 JSON，不带任何标记。
  const body = /^\s*(?:```(?:json)?\s*)?(\{[\s\S]*\})\s*(?:```\s*)?$/.exec(text)?.[1]
  if (!body) return false
  try {
    const data = JSON.parse(body)
    return (
      /^(?:list_files|read_file|write_file|run_command)$/.test(String(data.name)) &&
      (Object.hasOwn(data, 'arguments') || Object.hasOwn(data, 'parameters'))
    )
  } catch {
    return false
  }
}
