import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { selectedCli } from '../cli/active.ts'
import { versions } from '../cli/versions.ts'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import {
  cleanCatalog,
  safeModel,
  supportsEffort,
  type BridgeModel,
  type ModelCatalog
} from '../core/models.ts'
import { AgentError } from './types.ts'

export type Packet = Record<string, unknown>
export type PiDirectory = { path: string; current: () => boolean }
const version = versions.pi
const packageName = '@earendil-works/pi-coding-agent'
export const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export const unavailable = '中心未找到已验证的 Pi ' + version + '，请在运行环境中检查 Pi 和 Node.js。'
export const login = '中心没有可用 Pi 模型，请在中心核对 Pi 返回的模型列表。'
export const failed = '中心 Pi 未完成本次请求，请检查登录及模型可用性。'
export const mismatch = '中心 Pi 的模型或推理强度与所选值不一致，已停止请求。'
export const cancelled = 'Pi 请求已取消。'
export const profileChanged = '中心 Pi 配置已变化，请在中心刷新账号。'
export const record = (x: unknown): x is Packet => !!x && typeof x === 'object' && !Array.isArray(x)

// 直接运行核验过的官方包，避免解释项目目录里的 pi.cmd、脚本包装器或工作机传来的路径。
export function launcher(): { binary: string; entry: string; sdk?: string } {
  const cli = selectedCli('pi')
  if (cli?.entry)
    return { binary: selectedCli('node')?.binary ?? cli.binary, entry: cli.entry, sdk: cli.sdk }
  return systemPi()
}
export function systemPi() {
  const win = process.platform === 'win32'
  const home = homedir()
  const nodePaths = win
    ? [
        ...(process.env.PATH ?? process.env.Path ?? '')
          .split(';')
          .filter((dir) => /^[A-Z]:\\Program Files\\nodejs\\?$/i.test(dir))
          .map((dir) => join(dir, 'node.exe')),
        join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
        join(home, 'AppData/Local/Programs/nodejs/node.exe')
      ]
    : ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']
  if (/^node(?:\.exe)?$/i.test(basename(process.execPath))) nodePaths.unshift(process.execPath)
  const roots = win
    ? [join(process.env.APPDATA || join(home, 'AppData/Roaming'), 'npm/node_modules')]
    : [
        join(home, '.npm-global/lib/node_modules'),
        join(home, '.local/lib/node_modules'),
        '/opt/homebrew/lib/node_modules',
        '/usr/local/lib/node_modules',
        '/usr/lib/node_modules',
        join(dirname(process.execPath), '../lib/node_modules')
      ]
  try {
    const node = nodePaths.find(
      (path) => isAbsolute(path) && !/^[/\\]{2}/.test(path) && existsSync(path)
    )
    if (node) {
      const binary = realpathSync.native(node)
      for (const dir of roots) {
        const root = join(dir, packageName)
        const entry = join(root, 'dist/bundle/cli.js')
        if (!isAbsolute(dir) || /^[/\\]{2}/.test(dir) || !existsSync(entry)) continue
        if (!lstatSync(entry).isFile() || relative(realpathSync.native(entry), entry) !== '') continue
        const meta = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
        if (
          meta.name === packageName &&
          meta.version === version &&
          meta.bin?.pi === 'dist/bundle/cli.js'
        )
          return { binary, entry }
      }
    }
  } catch {
    /* 不回传中心安装路径或异常原文。 */
  }
  throw new AgentError(unavailable, 'CENTER_RUNTIME_FAILED')
}

export function identifier(value: unknown) {
  if (
    !record(value) ||
    typeof value.provider !== 'string' ||
    typeof value.id !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value.provider) ||
    !safeModel(value.id) ||
    !value.id ||
    value.api === 'pi-virtual' ||
    (value.type !== undefined && value.type !== 'chat') ||
    !Array.isArray(value.input) ||
    !value.input.includes('text')
  )
    return
  const full = value.provider + '/' + value.id
  if (safeModel(full)) return full
}

// RPC 结果含完整供应商配置，严格白名单投影。档位规则与 Pi 1.8 的 getSupportedThinkingLevels 一致。
export function catalog(raw: unknown, state: Packet): ModelCatalog {
  if (!Array.isArray(raw)) throw Error()
  const selected = identifier(state.model)
  const data: BridgeModel[] = []
  for (const item of raw) {
    const model = identifier(item)
    if (!model) continue
    const map = record(item.thinkingLevelMap) ? item.thinkingLevelMap : {}
    const choices =
      item.reasoning === true
        ? levels.filter(
            (level) =>
              map[level] !== null && (!['xhigh', 'max'].includes(level) || map[level] !== undefined)
          )
        : []
    // 只接受与模型 ID 同文的大小写、空格和分隔符变化，避免转发私有配置别名。
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const compact = (s: string) => s.replace(/[-_ ]/g, '').toLowerCase()
    const friendly =
      /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,99}$/.test(name) && compact(name) === compact(item.id)
    const row: BridgeModel = {
      model,
      displayName: friendly ? name : model,
      isDefault: model === selected,
      images: Array.isArray(item.input) && item.input.includes('image'),
      supportedReasoningEfforts: choices.map((reasoningEffort) => ({
        reasoningEffort,
        description: reasoningEffort
      }))
    }
    if (row.isDefault && supportsEffort(row, state.thinkingLevel))
      row.defaultReasoningEffort = state.thinkingLevel
    data.push(row)
  }
  return cleanCatalog({ data, model: selected })
}
