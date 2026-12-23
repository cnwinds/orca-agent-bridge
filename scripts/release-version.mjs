import { newer } from '../src/update/release.ts'

const valid = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/

export function buildVersion(base, requested = base) {
  if (!valid.test(base) || !valid.test(requested)) throw Error('版本号应为 x.y.z')
  if (newer(base, requested)) throw Error('发布版本早于源码清单')
  return requested
}

export function planRelease(ref, tags) {
  const version = ref.startsWith('release-') ? ref.slice(8) : ''
  if (!valid.test(version)) throw Error('请使用 release-x.y.z 格式的源码标签')
  const tag = 'v' + version
  const latest = tags.find(
    (t) => t.startsWith('v') && valid.test(t.slice(1)) && newer(t.slice(1), version)
  )
  if (latest) throw Error('已有更高版本 ' + latest + '，拒绝回退')
  return { version, tag, existing: tags.includes(tag) }
}
