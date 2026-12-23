import { isAbsolute } from 'node:path'
import { extraAgent } from './access.ts'
import type { State, UpdateMode, ExtraAgent } from '../protocol.ts'
import { safeModel } from './models.ts'
export type Rule = {
  agent?: ExtraAgent
  agy?: boolean
  both?: boolean
  id: string
  path: string
  model: string
  fullAccess: boolean
}
export type Automation = { pin: string; updates: UpdateMode; rules: Rule[] }
export function emptyAutomation(pin = ''): Automation {
  return { pin, updates: 'off', rules: [] }
}
export function restoreAutomation(input?: Automation): Automation {
  if (!input || typeof input.pin !== 'string' || !/^[a-f0-9]{64}$/.test(input.pin))
    return emptyAutomation()
  const value = emptyAutomation(input.pin)
  if (input.updates === 'download' || input.updates === 'auto') value.updates = input.updates
  if (Array.isArray(input.rules))
    for (const r of input.rules) {
      if (
        r &&
        typeof r.id === 'string' &&
        typeof r.path === 'string' &&
        safeModel(r.model) &&
        typeof r.fullAccess === 'boolean' &&
        (r.agent === undefined || (extraAgent(r.agent) && !r.agy && !r.both)) &&
        (r.agy === undefined || typeof r.agy === 'boolean') &&
        (r.both === undefined || r.both === false || (r.both === true && r.agy === true && !r.model)) &&
        ((r.id === '' && r.path === '') || (r.id && isAbsolute(r.path) && !/^[/\\]{2}/.test(r.path)))
      )
        value.rules.push({
          ...(r.agent ? { agent: r.agent } : {}),
          ...(r.agy ? { agy: true } : {}),
          ...(r.both ? { both: true } : {}),
          id: r.id,
          path: r.path,
          model: r.model,
          fullAccess: r.fullAccess
        })
    }
  return value
}
export function matchRule(a: Automation, w: State['workspace']) {
  if (w) return a.rules.find((r) => !r.id || (r.id === w.id && r.path === w.path))
}
export function withRule(a: Automation, rule: Rule): Automation {
  // 全部项目与逐项目两种范围互斥，避免留下不可见的全局授权。
  return { ...a, rules: rule.id ? [...a.rules.filter((r) => !!r.id && r.id !== rule.id), rule] : [rule] }
}
