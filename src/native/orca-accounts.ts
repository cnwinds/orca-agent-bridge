import childProcess from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { cleanEnv } from '../core/platform.ts'
import { Fault, fault } from '../core/diagnostics.ts'

// 只留在桌面中心进程。email 用于启动后核对身份，额度均为剩余百分比。
export type AccountRow = {
  id: string
  email: string
  home?: string
  active?: boolean
  session?: number
  weekly?: number
  updatedAt: number
  plan?: string
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const maxAge = 15 * 60_000
const fullTimeout = 8000
const loginTimeout = 2000
const readFailed = () => fault('ACCOUNT_READ_FAILED')
const invalidResponse = () => fault('ACCOUNT_INVALID')
const timedOut = () => fault('ACCOUNT_TIMEOUT', { stoppedBy: 'timeout' })
type RecordValue = Record<string, unknown>
function record(value: unknown): value is RecordValue {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// 只按 execFile 的结构化错误字段区分原因，不读取消息文本，也不把原始异常带出。
function execError(error: unknown): Fault {
  if (error instanceof Fault) return error
  const value: RecordValue = record(error) ? error : {}
  if (
    value.code === 'ETIMEDOUT' ||
    (value.killed === true &&
      value.signal === 'SIGKILL' &&
      (value.code === null || value.code === undefined))
  )
    return timedOut()
  if (value.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return invalidResponse()
  return readFailed()
}

function localPath(path: string, file = false): boolean {
  if (
    !isAbsolute(path) ||
    /^[\\/]{2}|[\x00-\x1f]/.test(path) ||
    path !== resolve(path) ||
    dirname(path) === path
  )
    return false
  try {
    const info = lstatSync(path)
    return (
      (file ? info.isFile() && info.nlink === 1 : info.isDirectory()) &&
      relative(realpathSync.native(path), path) === ''
    )
  } catch {
    return false
  }
}

async function snapshot(profile: string, loginOnly: boolean, timeout: number) {
  const resources =
    process.env.ORCA_APP_RESOURCES_PATH ||
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ||
    join(dirname(process.execPath), process.platform === 'darwin' ? '../Resources' : 'resources')
  const name =
    process.platform === 'win32' ? 'orca.exe' : process.platform === 'darwin' ? 'orca' : 'orca-ide'
  const bin = join(resources, 'bin')
  const binary = join(bin, name)
  if (!localPath(profile) || !localPath(resources) || !localPath(bin) || !localPath(binary, true))
    throw readFailed()

  // 默认登录不依赖其他服务和额度。分配时仍需完整快照。account list 仅限本机。
  const stdout = await new Promise<string>((resolve, reject) => {
    childProcess.execFile(
      binary,
      ['account', 'list', ...(loginOnly ? ['--agent', 'codex'] : []), '--json'],
      {
        cwd: bin,
        env: { ...cleanEnv(), PATH: bin, ORCA_USER_DATA_PATH: profile },
        windowsHide: true,
        shell: false,
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8'
      },
      (error, data) => (error ? reject(execError(error)) : resolve(data))
    )
  })
  let response: unknown
  try {
    response = JSON.parse(stdout)
  } catch {
    throw invalidResponse()
  }
  if (!record(response) || response.ok !== true || !record(response.result)) throw invalidResponse()
  const codex = loginOnly ? response.result : response.result.codex
  if (!record(codex) || !Array.isArray(codex.accounts)) throw invalidResponse()
  return { codex, accounts: codex.accounts, rateLimits: response.result.rateLimits }
}

// 完整查询只在确认超时时于 16 秒总预算内重试一次。
async function fullSnapshot(profile: string) {
  try {
    return await snapshot(profile, false, fullTimeout)
  } catch (error) {
    if (!(error instanceof Fault) || error.code !== 'ACCOUNT_TIMEOUT') throw error
    return await snapshot(profile, false, fullTimeout)
  }
}

// 登录查询最多两次：先 2000ms 单项，失败后 8000ms 完整，不再重试。
async function loginSnapshot(profile: string) {
  try {
    return await snapshot(profile, true, loginTimeout)
  } catch {
    return await snapshot(profile, false, fullTimeout)
  }
}

// null 是套餐没有该窗口。任一已上报的窗口失效，都不能用另一个窗口掩盖。
function remaining(value: unknown, now: number, minutes: number): number | null | undefined {
  if (value === null) return null
  if (!record(value)) return
  const { usedPercent, resetsAt } = value
  if (
    value.windowMinutes !== minutes ||
    typeof usedPercent !== 'number' ||
    !(usedPercent >= 0 && usedPercent <= 100) ||
    typeof resetsAt !== 'number' ||
    !Number.isSafeInteger(resetsAt) ||
    resetsAt <= now
  )
    return
  return 100 - usedPercent
}

function applyUsage(row: AccountRow, data: unknown, now: number) {
  if (!record(data) || data.provider !== 'codex' || data.status !== 'ok' || data.error != null) return
  const { updatedAt, usageMetadata: meta, planType } = data
  if (
    typeof updatedAt !== 'number' ||
    !Number.isSafeInteger(updatedAt) ||
    updatedAt > now ||
    now - updatedAt > maxAge ||
    !record(meta) ||
    meta.apiKeyBilling ||
    meta.signedOutAt ||
    meta.unverifiableOwner
  )
    return
  const owner = meta.readingAccount
  if (
    !record(owner) ||
    owner.runtime !== 'host' ||
    owner.wslDistro != null ||
    owner.accountId !== (row.id === 'system' ? null : row.id)
  )
    return
  const session = remaining(data.session, now, 300)
  const weekly = remaining(data.weekly, now, 10080)
  if (session === undefined || weekly === undefined || (session === null && weekly === null)) return
  row.updatedAt = updatedAt
  if (session !== null) row.session = session
  if (weekly !== null) row.weekly = weekly
  if (
    typeof planType === 'string' &&
    /^(free|go|plus|pro|pro_lite|prolite|team|business|enterprise|edu)$/i.test(planType)
  )
    row.plan = planType
}

function validEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@\p{C}]+@[^\s@\p{C}]+$/u.test(value)
}

function applySnapshot(rows: Map<string, AccountRow>, active: unknown, limits: RecordValue) {
  if (record(limits.codexTarget) && limits.codexTarget.runtime !== 'host') return
  const now = Date.now()
  const inactive = new Map<string, unknown>()
  if (Array.isArray(limits.inactiveCodexAccounts)) {
    for (const item of limits.inactiveCodexAccounts) {
      if (!record(item) || typeof item.accountId !== 'string') continue
      const { accountId, rateLimits } = item
      const valid =
        !inactive.has(accountId) &&
        item.isFetching === false &&
        record(rateLimits) &&
        item.updatedAt === rateLimits.updatedAt
      inactive.set(accountId, valid ? rateLimits : null)
    }
  }
  for (const row of rows.values()) {
    const system = row.id === 'system'
    const current = system ? active === null : row.id === active
    const reading = current ? limits.codex : inactive.get(system ? 'codex-system-default' : row.id)
    applyUsage(row, reading, now)
  }
}

export async function readOrcaAccounts(mode: 'full' | 'login' = 'full'): Promise<AccountRow[]> {
  const profile = process.env.ORCA_USER_DATA_PATH || ''
  try {
    // 暂时不可用或宿主不支持单项查询时，用完整命令再读一次，不再重试。
    const { codex, accounts, rateLimits } =
      mode === 'login' ? await loginSnapshot(profile) : await fullSnapshot(profile)
    const rows = new Map<string, AccountRow>()
    const system = codex.systemDefault
    if (
      record(system) &&
      system.hasAuth === true &&
      system.authKind === 'oauth' &&
      validEmail(system.email)
    )
      rows.set('system', { id: 'system', email: system.email, updatedAt: 0 })

    // 不接受快照提供的路径，只从本实例的目录与已验证 ID 派生。逐级拒绝链接。
    const base = join(profile, 'codex-accounts')
    if (localPath(base)) {
      const seen = new Set<string>()
      for (const account of accounts) {
        if (!record(account) || account.managedHomeRuntime !== 'host' || account.wslDistro != null)
          continue
        const { id, email } = account
        if (typeof id !== 'string' || !uuid.test(id)) continue
        if (seen.has(id)) {
          rows.delete(id)
          continue
        }
        seen.add(id)
        if (!validEmail(email) || account.signedOutAt != null) continue
        const dir = join(base, id)
        const home = join(dir, 'home')
        if (localPath(dir) && localPath(home))
          rows.set(id, {
            id,
            email,
            home,
            updatedAt: 0,
            ...(id === codex.activeAccountId && { active: true })
          })
      }
    }
    if (mode === 'full' && record(rateLimits)) applySnapshot(rows, codex.activeAccountId, rateLimits)
    return [...rows.values()]
  } catch (error) {
    // 文件系统等其它异常可能携带敏感内容，只保留受控错误。
    if (error instanceof Fault) throw error
    throw readFailed()
  }
}
