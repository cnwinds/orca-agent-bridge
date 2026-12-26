import type { UsageTotals } from './protocol.ts'

// 六位小数可保留单个 Token。去掉末尾的零，小额调用也不会显示成 0M。
export function millions(n: number) {
  return (n / 1_000_000).toFixed(6).replace(/\.?0+$/, '') + 'M'
}

export function tokens(s: UsageTotals) {
  if (!s.reported) return 'Token 未知'
  return (s.reported < s.turns ? '已知 ' : '') + millions(s.tokens) + ' Token'
}

export function tokenParts(s: UsageTotals) {
  const parts: [string, string][] = []
  const missing = s.tokens - s.input - s.output
  if (missing === s.tokens) return parts
  const unsplit = s.input - s.uncached - s.cached
  if (unsplit > 0 && unsplit === s.input) {
    parts.push(['输入（含缓存）', millions(s.input)], ['缓存命中', '未知'])
  } else if (s.input || !missing) {
    parts.push(['未命中输入', millions(s.uncached)], ['缓存命中', millions(s.cached)])
    if (unsplit > 0) parts.push(['缓存未知的输入', millions(unsplit)])
  }
  if (s.output || !missing) parts.push(['输出', millions(s.output)])
  if (missing > 0) parts.push(['未拆分', millions(missing)])
  return parts
}

export function breakdown(s: UsageTotals) {
  if (!s.reported) return ''
  return (
    tokenParts(s)
      .map((part) => part.join(' '))
      .join(' · ') || '未返回 Token 明细'
  )
}

export function usd(nanoUsd: number) {
  // 先把整数金额舍入到显示单位，避免 1.005 美元转成浮点数后被截为 1.00。
  const digits = nanoUsd < 10_000_000 ? 4 : 2
  const units = Math.round(nanoUsd / 10 ** (9 - digits))
  return nanoUsd < 100_000 ? '< $0.0001' : '$' + (units / 10 ** digits).toFixed(digits)
}

export function partialEstimate(s: UsageTotals) {
  return s.priced < s.tokens || s.reported < s.turns
}

export function estimate(s: UsageTotals) {
  if (!s.priced) return s.reported ? '未估价' : ''
  return 'API 估算 ' + usd(s.nanoUsd) + (partialEstimate(s) ? '（仅计 ' + millions(s.priced) + '）' : '')
}
