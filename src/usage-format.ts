import type { Device, UsageTotals } from './protocol.ts'

// 仅在显示时把整数计量值四舍五入。小于半个显示单位的正数不能误报为零。
export function millions(n: number) {
  const units = Math.round(n / 10_000)
  return n > 0 && !units ? '< 0.01M' : (units / 100).toFixed(2) + 'M'
}

export function percent(n: number) {
  return (Number.isInteger(n) ? String(n) : (Math.round(n * 100) / 100).toFixed(2)) + '%'
}

export function tokens(s: Pick<UsageTotals, 'reported' | 'turns' | 'tokens'>) {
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
  const cents = Math.round(nanoUsd / 10_000_000)
  return nanoUsd > 0 && !cents ? '< $0.01' : '$' + (cents / 100).toFixed(2)
}

export function priceLabel(s: Pick<UsageTotals, 'priced' | 'nanoUsd'>) {
  if (!s.priced) return '未估价'
  return usd(s.nanoUsd)
}

export function partialEstimate(s: Pick<UsageTotals, 'reported' | 'turns' | 'priced' | 'tokens'>) {
  return s.priced < s.tokens || s.reported < s.turns
}

// 设备列表、折叠用量和分组合计使用同一套缺报与估价标记。
export function usagePrice(
  s: Pick<UsageTotals, 'reported' | 'turns' | 'priced' | 'tokens' | 'nanoUsd'>,
  missing = false
) {
  if (!s.priced) return '未估价'
  return (missing || partialEstimate(s) ? '部分估价 ' : '估价 ') + priceLabel(s)
}

// 按当前成员合计原始数值，离线和暂停前的消费也归入当天。缺少记录不等于没有使用。
export function groupToday(members: readonly Device[]) {
  const total = { turns: 0, reported: 0, tokens: 0, priced: 0, nanoUsd: 0 }
  let missing = false
  for (const member of members) {
    const today = member.usage?.today
    if (!today) {
      missing = true
      continue
    }
    total.turns += today.turns
    total.reported += today.reported
    total.tokens += today.tokens
    total.priced += today.priced
    total.nanoUsd += today.nanoUsd
  }
  if (!total.turns) return { tokens: missing ? '今日用量未知' : '今日未使用', price: '' }
  const counted = missing && total.reported === total.turns ? '已知 ' : ''
  return {
    tokens: '今日合计 ' + counted + tokens(total),
    price: usagePrice(total, missing)
  }
}

export function estimate(s: UsageTotals) {
  if (!s.priced) return s.reported ? '未估价' : ''
  return 'API 估算 ' + priceLabel(s) + (partialEstimate(s) ? '（仅计 ' + millions(s.priced) + '）' : '')
}
