import { isAbsolute } from 'node:path'
import { extraAgent, provider, providers } from './access.ts'
import type { State, UpdateMode, ExtraAgent, Provider } from '../protocol.ts'
import { safeModel } from './models.ts'
// 新授权显式记录当时选用的服务。升级或中心追加授权不扩大已有自动接入范围。
export function validProviders(ids: unknown): ids is Provider[] {
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.length <= providers.length &&
    new Set(ids).size === ids.length &&
    Array.from(ids).every(provider)
  )
}
export type Rule = {
  providers?: Provider[]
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
  if (input.updates === 'download' || input.updates === 'auto' || input.updates === 'center')
    value.updates = input.updates
  if (Array.isArray(input.rules))
    for (const r of input.rules) {
      if (
        r &&
        typeof r.id === 'string' &&
        typeof r.path === 'string' &&
        safeModel(r.model) &&
        typeof r.fullAccess === 'boolean' &&
        (r.providers === undefined ||
          (validProviders(r.providers) &&
            !r.model &&
            r.agent === undefined &&
            r.agy === undefined &&
            r.both === undefined)) &&
        (r.agent === undefined || (extraAgent(r.agent) && !r.agy && !r.both)) &&
        (r.agy === undefined || typeof r.agy === 'boolean') &&
        (r.both === undefined || r.both === false || (r.both === true && r.agy === true && !r.model)) &&
        ((r.id === '' && r.path === '') || (r.id && isAbsolute(r.path) && !/^[/\\]{2}/.test(r.path)))
      )
        value.rules.push({
          ...(r.providers ? { providers: [...r.providers] } : {}),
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
