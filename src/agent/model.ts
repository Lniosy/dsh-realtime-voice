/** Fast-model calls through the host LLM service, so provider login, routing and retries stay in DSH. */
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { Config } from '../config.ts'
import { VoiceError } from '../util.ts'
import type { DecideRequest, Decision, ToolCall } from './loop.ts'

const LOWEST = ['off', 'none', 'minimal', 'low'] as const

/** Pick a reasoning effort that this model actually lists. Unsupported values are omitted so the call still runs. */
export function pickReasoningEffort(declared: readonly string[] | undefined, explicit: string): string | undefined {
  if (explicit !== '') return declared?.includes(explicit) ? explicit : undefined
  if (declared === undefined || declared.length === 0) return undefined
  for (const level of LOWEST) if (declared.includes(level)) return level
  return undefined
}

export function createDecide(ctx: Context, config: Config['model']): (request: DecideRequest, signal: AbortSignal) => Promise<Decision> {
  const efforts = new Map<string, Promise<string | undefined>>()

  return async (request, signal) => {
    const llm = ctx.get('llm')
    if (!llm) throw new VoiceError('NO_MODEL', 'DSH 没有可用的模型服务 / no model service', true)
    const fallback = ctx.get('agentDefaultModel')?.currentSelection()
    const custom = config.provider !== '' && config.model !== ''
    const provider = custom ? config.provider : fallback?.provider
    const model = custom ? config.model : fallback?.model
    if (!provider || !model) throw new VoiceError('NO_MODEL', '请先在 DSH 设置中选择默认模型 / choose a default model in DSH', true)

    const key = `${provider}\0${model}`
    let pending = efforts.get(key)
    if (!pending) {
      pending = (async () => {
        try {
          const info = await llm.resolveModelInfo(provider, model)
          return pickReasoningEffort(info.reasoning?.efforts.map(effort => String(effort.id)), config.reasoningEffort)
        } catch (error) {
          efforts.delete(key)
          throw error
        }
      })()
      efforts.set(key, pending)
    }
    let effort: string | undefined
    try { effort = await pending } catch { effort = undefined }

    const timeout = AbortSignal.timeout(config.timeoutMs)
    const run = async (reasoningEffort: string | undefined): Promise<Decision> => {
      const options = {
        provider, model, system: request.system, maxTokens: request.maxTokens ?? config.maxTokens,
        messages: [{ role: 'user', content: [{ type: 'text', text: request.prompt }] }],
        tools: request.tools.map(tool => ({ ...tool })),
        signal: AbortSignal.any([signal, timeout]),
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
      } as unknown as GenerateOptions
      let text = ''
      const calls: ToolCall[] = []
      for await (const chunk of llm.stream(options)) {
        signal.throwIfAborted()
        if (chunk.type === 'block-end') {
          if (chunk.block.type === 'text') text += chunk.block.text
          else if (chunk.block.type === 'tool-call') calls.push({ name: chunk.block.name, arguments: chunk.block.arguments })
        } else if (chunk.type === 'finish') {
          const { reason } = chunk
          if (reason.kind === 'error' || reason.kind === 'aborted') {
            signal.throwIfAborted()
            if (reasoningEffort !== undefined && reason.failure.code === 'UNSUPPORTED_REASONING_EFFORT') return await run(undefined)
            throw new VoiceError('MODEL_FAILED', timeout.aborted ? '模型响应超时 / model timed out'
              : `模型调用失败 / model call failed: ${reason.failure.message}`, true)
          }
          // A call cut off at the token limit may carry incomplete arguments.
          if (reason.kind === 'max-tokens') throw new VoiceError('MODEL_TRUNCATED', '模型输出被截断，请调大 model.maxTokens / model output was truncated', true)
        }
      }
      return { text, calls }
    }
    try { return await run(effort) } catch (error) {
      signal.throwIfAborted()
      if (effort !== undefined && error instanceof Error && /UNSUPPORTED_REASONING_EFFORT|does not support reasoning effort/.test(error.message)) {
        return await run(undefined)
      }
      throw error
    }
  }
}
