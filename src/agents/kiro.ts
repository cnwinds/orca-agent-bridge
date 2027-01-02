import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { cleanCatalog } from '../core/models.ts'
import { versions } from '../cli/versions.ts'
import { cleanEnv } from '../core/platform.ts'
import { kiroModel, openKiro, type KiroChatOptions } from './kiro-chat.ts'
import { AgentError, type TextAgent } from './types.ts'

type Input = Parameters<TextAgent['run']>[0]
type Invoke = (
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  stdin?: string,
  activity?: () => void
) => Promise<string>

export function binaryPath() {
  const paths =
    process.platform === 'win32'
      ? [
          join(
            process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
            'Kiro-Cli',
            'kiro-cli.exe'
          )
        ]
      : [
          join(homedir(), '.local', 'bin', 'kiro-cli'),
          '/usr/local/bin/kiro-cli',
          '/opt/homebrew/bin/kiro-cli'
        ]
  const binary = paths.find((p) => isAbsolute(p) && !/^[/\\]{2}/.test(p) && existsSync(p))
  if (!binary) throw Error()
  return realpathSync.native(binary)
}

const invoke: Invoke = async (args, cwd, env, signal, stdin, activity) => {
  const binary = binaryPath()
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const proc = spawn(binary, args, {
      env,
      cwd,
      windowsHide: true,
      shell: false,
      signal
    })
    const chunks: Buffer[] = []
    let bytes = 0
    proc.stderr.resume()
    proc.stdout.on('data', (data: Buffer) => {
      bytes += data.length
      if (bytes > 2 * 1024 * 1024) {
        proc.kill()
        return
      }
      chunks.push(data)
      activity?.()
    })
    proc.once('error', reject)
    proc.stdin.on('error', () => proc.kill())
    proc.once('close', (code) =>
      code === 0 && bytes <= 2 * 1024 * 1024
        ? resolve(Buffer.concat(chunks).toString('utf8'))
        : reject(Error())
    )
    proc.stdin.end(stdin)
  })
}

export type KiroOptions = {
  spawn?: KiroChatOptions['spawn']
  environment?: NodeJS.ProcessEnv
  binary?: string
}

// V3 headless 支持关闭工作区信任。另建一次性全局档案，避免用户已有工具、钩子、
// MCP 或权限设置混入。只把官方命令列出的具体模型提供给工作机。
export function createKiro(run: Invoke = invoke, options: KiroOptions = {}): TextAgent {
  async function execute(parent?: AbortSignal, input?: Input) {
    const timeout = input ? undefined : AbortSignal.timeout(12000)
    const signal = timeout ? (parent ? AbortSignal.any([timeout, parent]) : timeout) : parent!
    const root = mkdtempSync(join(tmpdir(), 'bridge-kiro-'))
    try {
      const cwd = join(root, 'empty')
      const home = join(root, 'home')
      mkdirSync(cwd)
      mkdirSync(join(home, 'agents'), { recursive: true })
      const env: NodeJS.ProcessEnv = { ...cleanEnv(), KIRO_HOME: home, NO_COLOR: '1', DO_NOT_TRACK: '1' }
      if (process.env.KIRO_API_KEY) env.KIRO_API_KEY = process.env.KIRO_API_KEY
      const command = (args: string[], text?: string, activity?: () => void) =>
        run(args, cwd, env, signal, text, activity)
      const [namePart, actual] = (await command(['--version'])).trim().split(/\s+/)
      if (namePart !== 'kiro-cli' || actual !== versions.kiro)
        throw new AgentError(
          '请在中心检查 Kiro CLI 版本，要求 ' + versions.kiro + '。',
          'CENTER_RUNTIME_FAILED'
        )
      if (!input) return await command(['chat', '--list-models', '--format', 'json'])
      const name = 'bridge-' + randomUUID()
      writeFileSync(
        join(home, 'agents', name + '.json'),
        JSON.stringify({
          name,
          description: 'Text only',
          prompt: 'Answer with text only.',
          tools: [],
          excludedTools: ['*'],
          resources: [],
          mcpServers: {},
          hooks: {},
          includeMcpJson: false,
          includePowers: false
        }),
        { flag: 'wx', mode: 0o600 }
      )
      const result = await command(
        [
          'chat',
          '--v3',
          '--no-interactive',
          '--workspace-trust',
          'untrusted',
          '--trust-tools=',
          '--agent',
          name,
          '--model',
          input.model,
          '--output-format',
          'text'
        ],
        input.prompt,
        input.activity
      )
      signal.throwIfAborted()
      return result.trim()
    } catch (error) {
      if (signal.aborted) {
        if (timeout?.aborted && signal.reason === timeout.reason)
          throw new AgentError('中心 Kiro 请求超时。', 'TIMEOUT')
        throw new AgentError('Kiro 请求已取消。', 'CANCELLED')
      }
      throw error
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
    }
  }
  function model(id: unknown): id is string {
    return kiroModel(id)
  }
  function openBinary() {
    if (options.binary) return options.binary
    if (options.spawn) return 'kiro-cli'
    try {
      return binaryPath()
    } catch {
      throw new AgentError(
        '无法启动 Kiro 原生会话，请检查中心的 Kiro CLI ' + versions.kiro + ' 和登录。'
      )
    }
  }
  return {
    id: 'kiro',
    name: 'Kiro',
    async models(signal) {
      try {
        const result = JSON.parse(await execute(signal))
        if (!Array.isArray(result?.models))
          throw new AgentError('Kiro 返回的模型列表格式异常。', 'CATALOG_INVALID')
        if (!result.models.length) throw new AgentError('Kiro 返回的模型列表为空。', 'CATALOG_EMPTY')
        return cleanCatalog({
          model: result.default_model,
          data: result.models.flatMap((row: unknown) => {
            if (!row || typeof row !== 'object' || !('model_id' in row) || !model(row.model_id))
              return []
            return [{ model: row.model_id }]
          })
        })
      } catch (error) {
        if (error instanceof AgentError) throw error
        throw new AgentError('无法读取 Kiro 模型，请检查中心的 Kiro CLI ' + versions.kiro + ' 和登录。')
      }
    },
    async run(input: Input) {
      if (!model(input.model) || input.effort)
        throw new AgentError('Kiro 模型或强度无效。', 'MODEL_MISMATCH')
      try {
        const text = await execute(input.signal, input)
        if (!text) throw Error()
        return text
      } catch (error) {
        if (error instanceof AgentError) throw error
        throw new AgentError(
          input.signal.aborted ? 'Kiro 请求已取消。' : 'Kiro 未返回文本，请检查登录和所选模型。'
        )
      }
    },
    open: async (host) =>
      openKiro(host, {
        binary: openBinary(),
        spawn: options.spawn,
        environment: options.environment
      })
  }
}
