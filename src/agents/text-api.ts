import { Fault, fault } from '../core/diagnostics.ts'
import { request } from 'node:https'
import { cleanCatalog, safeModel } from '../core/models.ts'
import { agentNames } from '../protocol.ts'
import { openApi } from './api-chat.ts'
import { AgentError, type TextAgent } from './types.ts'

type Api = 'gemini' | 'kimi'
type Json = Record<string, unknown>
type RunInput = Parameters<TextAgent['run']>[0]
type Call = (
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
  body?: Json,
  activity?: () => void
) => Promise<unknown>
const object = (x: unknown): x is Json => !!x && typeof x === 'object' && !Array.isArray(x)
const count = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0

// 只接受固定厂商地址，不信任工作机提供的路径、重定向或进程级 TLS 降级设置。
const call: Call = async (url, headers, signal, body, activity) => {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: body ? 'POST' : 'GET',
        signal,
        rejectUnauthorized: true,
        headers: { ...headers, 'Content-Type': 'application/json' }
      },
      (res) => {
        activity?.()
        if (res.statusCode !== 200) {
          const http = res.statusCode
          res.destroy()
          reject(
            fault(
              http === 401
                ? 'AUTH_FAILED'
                : http === 403
                  ? 'PROVIDER_DENIED'
                  : http === 429
                    ? 'RATE_LIMIT'
                    : 'API_FAILED',
              { http, mode: 'api', stage: 'model', stoppedBy: 'provider', delivered: true }
            )
          )
          return
        }
        const chunks: Buffer[] = []
        let bytes = 0
        res.on('error', reject)
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > 4 * 1024 * 1024) return res.destroy(Error())
          chunks.push(chunk)
          activity?.()
        })
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch {
            reject(Error())
          }
        })
      }
    )
    req.on('error', reject)
    req.end(body && JSON.stringify(body))
  })
}

// Gemini 的只读模式仍有本地读取能力。这里仅调用厂商接口，对话中只声明工作机的四个工具。
export function createTextApi(id: Api, env = process.env, send: Call = call): TextAgent {
  const gemini = id === 'gemini'
  const name = agentNames[id]
  const endpoint = gemini
    ? 'https://generativelanguage.googleapis.com/v1beta/'
    : env.ORCA_BRIDGE_KIMI_REGION === 'cn'
      ? 'https://api.moonshot.cn/v1/'
      : 'https://api.moonshot.ai/v1/'
  const variable = gemini ? 'GEMINI_API_KEY' : 'MOONSHOT_API_KEY'
  async function query(path: string, signal: AbortSignal, body?: Json, activity?: () => void) {
    const key = env[variable]?.trim()
    if (!key) throw new AgentError('请在中心设置 ' + variable + ' 并重启 Orca。', 'API_NOT_CONFIGURED')
    try {
      signal.throwIfAborted()
      const result = await send(
        new URL(path, endpoint),
        gemini ? { 'x-goog-api-key': key } : { Authorization: 'Bearer ' + key },
        signal,
        body,
        activity
      )
      signal.throwIfAborted()
      if (!object(result) || result.error) throw Error()
      return result
    } catch (e) {
      if (e instanceof Fault) throw e
      throw new AgentError(
        name + (signal.aborted ? ' 请求已取消或超时。' : ' 服务不可用，请检查中心的 API 密钥和模型。'),
        signal.aborted
          ? signal.reason?.name === 'TimeoutError'
            ? 'TIMEOUT'
            : 'CANCELLED'
          : 'API_FAILED'
      )
    }
  }
  // 只提交厂商返回的计数，缺报时不按零处理。
  function report(response: Json, usage: Parameters<TextAgent['run']>[0]['usage']) {
    const stats = gemini ? response.usageMetadata : response.usage
    if (!object(stats)) return
    const input = gemini ? stats.promptTokenCount : stats.prompt_tokens
    const generated = gemini ? stats.candidatesTokenCount : stats.completion_tokens
    const thoughts = gemini ? (stats.thoughtsTokenCount ?? 0) : 0
    const output = count(generated) && count(thoughts) ? generated + thoughts : undefined
    const details = object(stats.prompt_tokens_details) ? stats.prompt_tokens_details : {}
    const cached = gemini
      ? stats.cachedContentTokenCount
      : (details.cached_tokens ?? stats.cached_tokens)
    const total = gemini ? stats.totalTokenCount : stats.total_tokens
    if (count(total) && total > 0)
      usage?.({
        total,
        ...(count(input) && count(output) && input + output <= total
          ? {
              input,
              output,
              ...(count(cached) && cached <= input && { cached }),
              ...(count(thoughts) && thoughts > 0 && { reasoning: thoughts })
            }
          : {})
      })
  }
  function check(model: string, effort?: string) {
    if (!safeModel(model) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model) || effort)
      throw new AgentError('模型或推理强度不可用。', 'MODEL_MISMATCH')
  }
  const ask = (model: string, body: Json, signal: AbortSignal, activity?: () => void) =>
    gemini
      ? query('models/' + model + ':generateContent', signal, body, activity)
      : query('chat/completions', signal, { model, ...body }, activity)
  const failure = () => new AgentError(name + ' 未返回完整的纯文本回复。')
  return {
    id,
    name,
    async models(parent) {
      const timeout = AbortSignal.timeout(10000)
      const signal = parent ? AbortSignal.any([timeout, parent]) : timeout
      const data: { model: string; displayName: string; images: boolean }[] = []
      let token = ''
      for (let page = 0; page < 10; page++) {
        const result = await query(
          gemini
            ? 'models?pageSize=200' + (token ? '&pageToken=' + encodeURIComponent(token) : '')
            : 'models',
          signal
        )
        const list = gemini ? result.models : result.data
        if (!Array.isArray(list)) break
        for (const item of list) {
          if (!object(item)) continue
          if (
            gemini &&
            (!Array.isArray(item.supportedGenerationMethods) ||
              !item.supportedGenerationMethods.includes('generateContent'))
          )
            continue
          const model = gemini
            ? typeof item.name === 'string' && item.name.startsWith('models/')
              ? item.name.slice(7)
              : ''
            : item.id
          if (!safeModel(model) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model)) continue
          if (
            gemini
              ? !/^gemini-/i.test(model) || /image|audio|live|robotics|tts|computer-use/i.test(model)
              : !/^(kimi-|moonshot-)/i.test(model)
          )
            continue
          data.push({
            model,
            displayName: typeof item.displayName === 'string' ? item.displayName : model,
            images: gemini || item.supports_image_in === true || /vision/i.test(model)
          })
        }
        if (
          !gemini ||
          typeof result.nextPageToken !== 'string' ||
          !result.nextPageToken ||
          result.nextPageToken === token
        )
          break
        token = result.nextPageToken
      }
      return cleanCatalog({ data })
    },
    async open(host) {
      check(host.model, host.effort)
      return openApi(host, {
        gemini,
        usage: report,
        failure,
        ask: (model, body, signal, activity) => {
          check(model)
          return ask(model, body, signal, activity)
        }
      })
    },
    async run({ model, prompt, effort, signal, usage, activity }: RunInput) {
      check(model, effort)
      const response = await ask(
        model,
        gemini
          ? { contents: [{ role: 'user', parts: [{ text: prompt }] }] }
          : { messages: [{ role: 'user', content: prompt }], stream: false },
        signal,
        activity
      )
      report(response, usage)
      if (gemini) {
        const first = Array.isArray(response.candidates) && response.candidates[0]
        if (
          !object(first) ||
          first.finishReason !== 'STOP' ||
          !object(first.content) ||
          !Array.isArray(first.content.parts)
        )
          throw failure()
        const parts = first.content.parts
        if (parts.some((x) => !object(x) || typeof x.text !== 'string' || x.functionCall))
          throw failure()
        const result = parts
          .filter((x) => !x.thought)
          .map((x) => x.text)
          .join('')
        if (!result.trim()) throw failure()
        return result
      }
      const choice = Array.isArray(response.choices) && response.choices[0]
      if (
        !object(choice) ||
        choice.finish_reason !== 'stop' ||
        !object(choice.message) ||
        choice.message.tool_calls ||
        typeof choice.message.content !== 'string' ||
        !choice.message.content.trim()
      )
        throw failure()
      return choice.message.content
    }
  }
}
