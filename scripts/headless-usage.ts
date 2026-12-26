import { usagePeriods, type Device, type UsageTotals } from '../src/protocol.ts'
import { breakdown, estimate, percent, tokens } from '../src/usage-format.ts'
import type { Usage } from '../src/core/usage.ts'

export const USAGE_HELP = [
  'usage [编号] 查看用量及模型明细  ·  usage off|observe|smart|fixed 切换模式',
  'usage smart [reserve=20] [weekend=25] [auto=on] [hourly=60] [steps=13]',
  'limit <编号> [daily=80] [weight=1|2|3] [paused=on|off]  日限 0 表示不限'
].join('\n')

function options(parts: string[], keys: string[]) {
  const result: Record<string, number | boolean> = {}
  for (const part of parts) {
    const m = /^([a-z]+)=(on|off|\d{1,5})$/.exec(part)
    if (!m || !keys.includes(m[1]) || Object.hasOwn(result, m[1])) return
    const flag = m[2] === 'on' || m[2] === 'off'
    if (flag !== (m[1] === 'paused' || m[1] === 'auto')) return
    result[m[1]] = flag ? m[2] === 'on' : Number(m[2])
  }
  return result
}

function totals(s: UsageTotals, detail = false) {
  if (!s.turns) return '0 轮'
  return [
    s.turns + ' 轮',
    tokens(s) + '（' + s.reported + '/' + s.turns + ' 轮上报）',
    detail && breakdown(s),
    estimate(s),
    detail && s.extraNanoUsd > 0 && '部分请求长度未知，区间按短、长上下文单价估算'
  ]
    .filter(Boolean)
    .join(' · ')
}

function show(usage: Usage, devices: Device[], details = false) {
  const { settings: s, groups, error } = usage.view(devices)
  if (error) return error
  if (s.mode === 'off') return '用量管理已关闭。'
  const lines = [
    [
      s.mode,
      s.mode === 'observe' ? '仅统计，不拦截' : '执行限额',
      '每小时 ' + s.hourly + ' 轮',
      '每轮最多 ' + s.steps + ' 步'
    ].join(' · ')
  ]
  if (s.mode !== 'fixed') {
    lines.push(
      '本人保留 ' + s.reserve + '% · 周末 ' + s.weekend + '% · 自动学习 ' + (s.auto ? '开' : '关')
    )
    for (const g of groups)
      lines.push(
        [
          g.label,
          g.short != null ? '5 小时余 ' + percent(g.short) : '',
          g.week != null ? '周余 ' + percent(g.week) : '',
          g.left != null && g.target != null
            ? '今日余 ' + g.left.toFixed(2) + ' / ' + g.target.toFixed(2) + ' 个百分点'
            : '',
          g.weekend != null && s.auto ? '周末 ' + percent(g.weekend) : '',
          g.rate + ' 轮/小时',
          g.reason
        ]
          .filter(Boolean)
          .join(' · ')
      )
  }
  for (const device of devices) {
    if (!device.usage) continue
    const { limit, today, status } = device.usage
    lines.push(
      [
        device.id.slice(0, 12),
        device.name,
        details ? '' : '今日 ' + totals(today),
        '日限 ' + (limit.daily || '不限'),
        '权重 ' + limit.weight,
        limit.paused ? '已设置暂停' : '',
        status
      ]
        .filter(Boolean)
        .join(' · ')
    )
    if (details) {
      for (const { value, label } of usagePeriods) {
        const span = device.usage[value]
        lines.push(label + ' · ' + totals(span, true) + ' · 拦截 ' + span.blocked + ' 次')
        for (const m of span.models)
          lines.push('  ' + [m.agent, m.model, m.effort, totals(m, true)].filter(Boolean).join(' · '))
      }
    }
  }
  return lines.join('\n')
}

// 仅交互终端可调用。先完整校验参数和唯一设备编号，不允许部分生效。
export function usageCommand(usage: Usage, devices: Device[], words: string[]) {
  const [verb, key, ...args] = words
  if (verb === 'usage') {
    if (!key) return show(usage, devices)
    if (key === 'off' || key === 'observe' || key === 'smart' || key === 'fixed') {
      const edits = options(args, ['reserve', 'weekend', 'auto', 'hourly', 'steps'])
      if (!edits || (key === 'off' && args.length)) return USAGE_HELP
      const { settings } = usage.view([])
      // SQLite 的新文件默认受进程 umask 影响。只在同步落库期间收窄权限。
      const previous = process.umask(0o077)
      try {
        usage.configure({ ...settings, ...edits, mode: key })
      } catch {
        return '设置未保存。请检查 reserve 0–40、weekend 10–100、hourly 1–600、steps 1–13 和存储权限。'
      } finally {
        process.umask(previous)
      }
      return show(usage, devices)
    }
    if (args.length) return USAGE_HELP
  } else if (verb !== 'limit' || !args.length) return USAGE_HELP
  if (!/^[a-f0-9]{12}$/i.test(key ?? '')) return USAGE_HELP
  const matches = devices.filter((d) => d.id.startsWith(key.toLowerCase()))
  if (matches.length !== 1) return '请用 list 核对设备编号。'
  if (verb === 'usage') return show(usage, matches, true)
  const edits = options(args, ['daily', 'weight', 'paused'])
  if (!edits) return USAGE_HELP
  const view = usage.view(matches)
  if (view.error) return view.error
  const device = matches[0]
  if (view.settings.mode === 'off' || !device.usage) return '请先开启用量管理。'
  try {
    usage.setLimit(device.id, { ...device.usage.limit, ...edits })
  } catch {
    return '设置未保存。请检查 daily 0–10000、weight 1–3 和存储权限。'
  }
  return show(usage, matches)
}
