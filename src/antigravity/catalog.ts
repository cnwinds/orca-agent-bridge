import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstatSync, mkdtempSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { versions } from '../cli/versions.ts'
import { cleanEnv } from '../core/platform.ts'
import {
  cleanCatalog,
  safeModel,
  supportsEffort,
  type BridgeModel,
  type ModelCatalog
} from '../core/models.ts'

// 只使用中心用户自己安装、且已经过隔离用例验证的原生程序。不能在项目目录或远端参数中查找。
export const verifiedAgy = versions.antigravity
export function agyBinary() {
  const base = process.env.LOCALAPPDATA
  const locations =
    process.platform === 'win32'
      ? base
        ? [join(base, 'agy', 'bin', 'agy.exe')]
        : []
      : [
          join(homedir(), '.local', 'bin', 'agy'),
          join(homedir(), '.gemini', 'bin', 'agy'),
          '/usr/local/bin/agy',
          '/opt/homebrew/bin/agy'
        ]
  for (const path of locations) {
    if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) continue
    try {
      if (lstatSync(path).isFile() && relative(realpathSync.native(path), path) === '') return path
    } catch {}
  }
  throw Error('中心没有找到 Antigravity CLI，请在中心安装并登录 agy。')
}
export function privateEnv(home: string) {
  return {
    ...cleanEnv(),
    HOME: home,
    USERPROFILE: home,
    GEMINI_HOME: join(home, '.gemini'),
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true'
  }
}
export function scratch() {
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-agy-')))
}
export async function removeScratch(dir: string) {
  await rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 }).catch(() => {})
}
type Raw = { modelId: string; name: string }
export function modelCatalog(rows: Raw[], selected = ''): ModelCatalog {
  const models = new Map<string, BridgeModel>()
  for (const { modelId, name } of rows.slice(0, 500)) {
    if (!modelId || !safeModel(modelId) || typeof name !== 'string') continue
    const split = /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/.exec(modelId)
    const model = split?.[1] || modelId,
      effort = split?.[2]
    let row = models.get(model)
    if (!row) {
      row = {
        model,
        displayName: effort ? name.replace(/\s*\([^()]*\)$/, '') : name,
        isDefault: false,
        images: true,
        supportedReasoningEfforts: []
      }
      models.set(model, row)
    }
    if (effort && !supportsEffort(row, effort)) {
      row.supportedReasoningEfforts.push({ reasoningEffort: effort, description: effort })
      row.defaultReasoningEffort ??= effort
    }
    if (selected === modelId) {
      row.isDefault = true
      if (effort) row.defaultReasoningEffort = effort
    }
  }
  if (!models.size) throw Error('Antigravity 未返回可用模型，请在中心核对 agy 模型列表。')
  return cleanCatalog({ data: [...models.values()] })
}
export function chooseModel(catalog: ModelCatalog, requested: string, effort?: string) {
  const row = catalog.data.find((r) => r.model === (requested || catalog.model))
  if (!row) throw Error('中心未提供这个 Antigravity 模型。')
  const level = effort || row.defaultReasoningEffort
  if (level && !supportsEffort(row, level)) throw Error('所选 Antigravity 模型不支持此推理强度。')
  return { model: row.model, effort: level, id: level ? row.model + '-' + level : row.model }
}
const exec = promisify(execFile)
export async function agyCatalog(signal?: AbortSignal) {
  const binary = agyBinary()
  const cwd = scratch()
  try {
    const opts = {
      cwd,
      env: privateEnv(cwd),
      timeout: 10000,
      windowsHide: true,
      signal,
      maxBuffer: 256 * 1024
    }
    const { stdout } = await exec(binary, ['--version'], opts)
    if (stdout.trim() !== verifiedAgy)
      throw Error('请在中心使用已验证的 Antigravity CLI ' + verifiedAgy + '。')
    const out = await exec(binary, ['models'], opts)
    const rows: Raw[] = []
    for (const line of out.stdout.split(/\r?\n/)) {
      const parts = /^([a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,95})\s+([^\t\x00-\x1f]{1,120})$/.exec(line.trim())
      if (parts && !/https?:|@/.test(parts[2])) rows.push({ modelId: parts[1], name: parts[2] })
    }
    return modelCatalog(rows)
  } catch (e) {
    if (e instanceof Error && !('code' in e) && e.message.includes('Antigravity')) throw e
    throw Error('中心读取 Antigravity 模型失败。请在中心检查 agy login --status 和 agy models。')
  } finally {
    void removeScratch(cwd)
  }
}
