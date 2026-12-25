import { nativePrompt, toolSchemas } from '../antigravity/mcp.ts'
import { record, type Host, type Input, type Packet } from './process-chat.ts'
import type { WorkChat } from './types.ts'

type Call = { id?: string; name: string; args?: Packet }
type Options = {
  gemini: boolean
  ask: (model: string, body: Packet, signal: AbortSignal) => Promise<Packet>
  usage: (response: Packet, report: Input['usage']) => void
  failure: () => Error
}
const historyLimit = 600000

// Gemini 与 Kimi 的函数调用。模型返回的消息原样留在上下文里，签名和思考字段不能丢。
class ApiChat implements WorkChat {
  private readonly host: Host
  private readonly options: Options
  private turns: Packet[][] = []
  private settled: Promise<unknown> = Promise.resolve()
  private readonly abort = new AbortController()

  constructor(host: Host, options: Options) {
    this.host = host
    this.options = options
  }

  private body(messages: Packet[]): Packet {
    const system = nativePrompt(this.host.windows)
    return this.options.gemini
      ? {
          systemInstruction: { parts: [{ text: system }] },
          contents: messages,
          tools: [
            {
              functionDeclarations: toolSchemas.map(({ name, description, parameters }) => ({
                name,
                description,
                parameters: {
                  type: 'object',
                  properties: parameters.properties,
                  required: parameters.required
                }
              }))
            }
          ]
        }
      : {
          messages: [{ role: 'system', content: system }, ...messages],
          tools: toolSchemas.map((schema) => ({ type: 'function', function: schema })),
          stream: false
        }
  }

  private say(role: 'user' | 'assistant', text: string): Packet {
    return this.options.gemini
      ? { role: role === 'user' ? 'user' : 'model', parts: [{ text }] }
      : { role, content: text }
  }

  private parse(response: Packet): { message: Packet; text: string; calls: Call[] } {
    const list = this.options.gemini ? response.candidates : response.choices
    const first = Array.isArray(list) && list[0]
    if (!record(first)) throw this.options.failure()
    if (this.options.gemini) {
      const message = first.content
      if (
        !['STOP', 'MAX_TOKENS'].includes(String(first.finishReason)) ||
        !record(message) ||
        !Array.isArray(message.parts)
      )
        throw this.options.failure()
      const parts = message.parts.filter(record)
      return {
        message: { ...message, role: 'model' },
        text: parts
          .filter((part) => !part.thought && typeof part.text === 'string')
          .map((part) => part.text)
          .join(''),
        calls: parts.flatMap(({ functionCall: call }) =>
          record(call)
            ? [
                {
                  name: String(call.name),
                  ...(typeof call.id === 'string' && { id: call.id }),
                  args: record(call.args) ? call.args : {}
                }
              ]
            : []
        )
      }
    }
    const message = first.message
    if (!['stop', 'tool_calls', 'length'].includes(String(first.finish_reason)) || !record(message))
      throw this.options.failure()
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls.filter(record) : []
    return {
      message,
      text: typeof message.content === 'string' ? message.content : '',
      calls: calls.map((call) => {
        const f = record(call.function) ? call.function : {}
        let args: Packet | undefined
        try {
          const value: unknown = JSON.parse(String(f.arguments))
          if (record(value)) args = value
        } catch {
          /* 参数不完整时作为工具错误返回，由模型重新生成。 */
        }
        return { id: String(call.id), name: String(f.name), args }
      })
    }
  }

  private async execute({ name, args, id }: Call) {
    let output: string
    let failed = false
    try {
      if (!args) throw Error('Tool arguments must be a JSON object.')
      output = await this.host.tool(name, args)
    } catch (e) {
      failed = true
      output = e instanceof Error ? e.message : 'Workstation tool failed.'
    }
    if (!this.options.gemini)
      return { role: 'tool', tool_call_id: id, content: failed ? 'Error: ' + output : output }
    const response = failed ? { error: output } : { output }
    return { functionResponse: { name, ...(id && { id }), response } }
  }

  async send(input: Input) {
    await this.settled
    const done = this.turn(input)
    this.settled = done.catch(() => {})
    await done
  }

  private async turn({ model, text, delta, usage, signal: parent }: Input) {
    const signal = AbortSignal.any([parent, this.abort.signal])
    const turn = [this.say('user', text)]
    try {
      while (true) {
        signal.throwIfAborted()
        const response = await this.options.ask(
          model,
          this.body([...this.turns.flat(), ...turn]),
          signal
        )
        this.options.usage(response, usage)
        const { message, text, calls } = this.parse(response)
        if (!text.trim() && !calls.length) throw this.options.failure()
        turn.push(message)
        if (text) delta(text)
        if (!calls.length) break
        const results: Packet[] = []
        for (const call of calls) results.push(await this.execute(call))
        turn.push(...(this.options.gemini ? [{ role: 'user', parts: results }] : results))
      }
    } catch (e) {
      // 已经执行过的操作要留在上下文里，否则下一轮模型会当作没有发生。
      if (turn.length > 1) {
        turn.push(this.say('assistant', '(This turn was interrupted.)'))
        this.turns.push(turn)
      }
      throw e
    }
    this.turns.push(turn)
    while (this.turns.length > 1 && JSON.stringify(this.turns).length > historyLimit) this.turns.shift()
  }

  close() {
    this.abort.abort()
    this.turns = []
  }
}

export const openApi = (host: Host, options: Options): WorkChat => new ApiChat(host, options)
