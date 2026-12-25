import { isAbsolute } from 'node:path'
import { provider } from './access.ts'
import type { Provider, State } from '../protocol.ts'

type Workspace = NonNullable<State['workspace']>
// 只记录用户在哪些项目允许过完全访问，以及当时获准的服务。其他项目一律逐次审批。
export type Trust = {
  pin: string
  projects: { id: string; path: string; providers: Provider[] }[]
}
export const emptyTrust = (pin = ''): Trust => ({ pin, projects: [] })

export function restoreTrust(input?: Trust): Trust {
  if (!input || typeof input.pin !== 'string' || !/^[a-f0-9]{64}$/.test(input.pin)) return emptyTrust()
  const projects = Array.isArray(input.projects) ? input.projects : []
  return {
    pin: input.pin,
    projects: projects
      .filter(
        (p) =>
          p &&
          typeof p.id === 'string' &&
          !!p.id &&
          typeof p.path === 'string' &&
          isAbsolute(p.path) &&
          !/^[/\\]{2}/.test(p.path) &&
          Array.isArray(p.providers) &&
          p.providers.length > 0 &&
          p.providers.every(provider)
      )
      .map(({ id, path, providers }) => ({ id, path, providers: [...new Set(providers)] }))
  }
}

// 中心新增服务后需要重新确认，不沿用原来的完全访问。
export function trusted(trust: Trust, w: Workspace, offered: Provider[]): boolean {
  const project = trust.projects.find((p) => p.id === w.id && p.path === w.path)
  return !!project && offered.length > 0 && offered.every((id) => project.providers.includes(id))
}

export function withTrust(trust: Trust, w: Workspace, providers?: Provider[]): Trust {
  const projects = trust.projects.filter((p) => p.id !== w.id)
  if (providers) projects.push({ id: w.id, path: w.path, providers: [...providers] })
  return { ...trust, projects }
}
