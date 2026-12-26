/** Reuse of the host speech service, which owns DeepSeek sign-in and the local SenseVoice model. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-experimental-speech-to-text'
import type { Capability } from '../protocol.ts'
import { VoiceError } from '../util.ts'
import type { Config } from '../config.ts'
import type { Recognizer } from './asr.ts'
import { createDeepSeekRecognizer, createMockRecognizer } from './asr-deepseek.ts'
import { wavSeconds } from './wav.ts'

type SpeechService = Context['speechToText']

function hostStatus(service: SpeechService): Capability {
  const { providers, selection } = service.snapshot()
  const provider = providers.find(item => item.id === selection.providerId)
  if (!provider) return { available: false, detail: 'DSH 语音输入没有可用的识别器 / no DSH recognizer' }
  const { phase } = provider.preparation
  if (phase === 'ready' || phase === 'standby' || phase === 'waking') return { available: true, detail: `DSH · ${provider.name}` }
  const hint = phase === 'unavailable' ? '需要登录 DeepSeek 或配置 API key / sign in to DeepSeek'
    : phase === 'unprepared' ? '本地模型尚未下载，请在 DSH 语音输入设置中准备 / prepare the local model in DSH' : phase
  return { available: false, detail: `DSH · ${provider.name}: ${hint}` }
}

export function createHostRecognizer(service: () => SpeechService | undefined): Recognizer {
  const missing = { available: false, detail: 'DSH 语音输入插件未启用 / DSH voice input is not enabled' }
  return {
    status() { const current = service(); return current ? hostStatus(current) : missing },
    async transcribe(wav, signal) {
      const current = service()
      if (!current) throw new VoiceError('ASR_UNCONFIGURED', missing.detail)
      const status = hostStatus(current)
      if (!status.available) throw new VoiceError('ASR_NOT_READY', status.detail)
      wavSeconds(wav)
      return (await current.transcribe(current.resolve({ audio: wav }), signal)).text.trim()
    },
  }
}

/**
 * Pick the recognizer for each sentence.
 *
 * With `auto`, a mounted host service always wins, even while it is not ready: a user who chose the local model must
 * not have audio sent to the cloud because that model is still loading.
 */
export function createRecognizer(service: () => SpeechService | undefined, config: Config['asr']): Recognizer {
  if (config.provider === 'mock') return createMockRecognizer(config.mockText)
  const host = createHostRecognizer(service)
  if (config.provider === 'host') return host
  const direct = createDeepSeekRecognizer(config)
  if (config.provider === 'deepseek') return direct
  const pick = (): Recognizer => service() ? host : direct
  return { status: () => pick().status(), transcribe: (wav, signal) => pick().transcribe(wav, signal) }
}
