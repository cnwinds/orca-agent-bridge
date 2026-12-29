// 只核对安装文件。不执行客户端、不查询账户、不显示本机路径。
import { join } from 'node:path'
import {
  cursorProfile,
  dshProfile,
  inspectProfile,
  verifiedDshProfile
} from '../src/agents/hooked/profiles.ts'
const [name, base] = process.argv.slice(2)
const local = process.env.LOCALAPPDATA
if (name && !['cursor', 'dsh'].includes(name))
  throw Error('用法: node scripts/hook-probe.mjs [cursor|dsh] [安装目录]')
for (const [agent, profile, folder] of [
  ['cursor', cursorProfile, 'cursor-agent/versions/' + cursorProfile.version],
  ['dsh', dshProfile, 'Programs/Comate/resources/app/extensions/baiducomate.comate/dist/zulu-cli']
]) {
  if (name && name !== agent) continue
  try {
    const dir = base || join(local, folder)
    const results = inspectProfile(dir, agent === 'dsh' ? (verifiedDshProfile(dir) ?? profile) : profile)
    console.log(JSON.stringify({ agent, expectedVersion: profile.version, results }, null, 2))
    if (results.some((r) => !r.valid)) process.exitCode = 1
  } catch {
    console.error(agent + ' 安装目录不可用，请指定待核对的版本目录。')
    process.exitCode = 1
  }
}
