/** Direct client of the DeepSeek speech recognition API, plus the explicit mock used by tests and demos. */
import { randomUUID } from 'node:crypto'
import { VoiceError, redact } from '../util.ts'
import type { Recognizer } from './asr.ts'
import { wavSeconds } from './wav.ts'

/** Service limits documented by DeepSeek. */
const MAX_SECONDS = 120
const MAX_BYTES = 8 * 1024 * 1024
const MAX_RESPONSE_CHARS = 1_000_000

export interface DeepSeekAsrOptions {
  readonly endpoint: string
  readonly apiKeyEnv: string
  readonly timeoutMs: number
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof fetch
}

const FAILURES: Readonly<Record<number, string>> = {
  400: '录音格式被拒绝 / audio was rejected', 401: 'API key 无效 / API key was rejected', 402: '余额不足 / insufficient balance',
  413: '录音过大 / audio is too large', 429: '请求过于频繁 / rate limited', 503: '识别服务繁忙 / service is busy',
}

function endpointUrl(value: string): URL {
  const url = new URL(value)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error('asr.endpoint must use https')
  return url
}

export function createDeepSeekRecognizer(options: DeepSeekAsrOptions): Recognizer {
  const endpoint = endpointUrl(options.endpoint)
  const key = (): string => (options.env ?? process.env)[options.apiKeyEnv]?.trim() ?? ''
  const missing = `未设置环境变量 ${options.apiKeyEnv}，且 DSH 语音输入插件未启用 / set ${options.apiKeyEnv} or enable DSH voice input`
  return {
    status: () => key() === '' ? { available: false, detail: missing } : { available: true, detail: 'DeepSeek ASR API' },
    async transcribe(wav, signal) {
      if (key() === '') throw new VoiceError('ASR_UNCONFIGURED', missing)
      if (wavSeconds(wav) > MAX_SECONDS || wav.length > MAX_BYTES) throw new VoiceError('ASR_TOO_LONG', '录音超过 120 秒或 8 MiB / recording is too long')
      const boundary = `dsh-voice-${randomUUID()}`
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
        wav, Buffer.from(`\r\n--${boundary}--\r\n`),
      ])
      const timeout = AbortSignal.timeout(options.timeoutMs)
      let status: number
      let payload: string
      try {
        const response = await (options.fetch ?? fetch)(endpoint, {
          method: 'POST', body, redirect: 'error', signal: AbortSignal.any([signal, timeout]),
          headers: { authorization: `Bearer ${key()}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
        })
        status = response.status
        payload = (await response.text()).slice(0, MAX_RESPONSE_CHARS)
      } catch (error) {
        signal.throwIfAborted()
        if (timeout.aborted) throw new VoiceError('ASR_TIMEOUT', '语音识别超时 / speech recognition timed out')
        throw new VoiceError('ASR_NETWORK', `语音识别网络错误 / network error: ${redact(error instanceof Error ? error.message : String(error))}`)
      }
      if (status !== 200) throw new VoiceError('ASR_HTTP', `语音识别失败 / recognition failed (HTTP ${status})：${FAILURES[status] ?? '服务错误 / service error'}`)
      let text: unknown
      try { text = (JSON.parse(payload) as { text?: unknown }).text } catch { /* Reported below as an invalid answer. */ }
      if (typeof text !== 'string') throw new VoiceError('ASR_INVALID', '语音识别返回了无效结果 / invalid recognition result')
      return text.trim()
    },
  }
}

/** Fixed transcript. Used only when configuration selects it, never as a silent fallback. */
export function createMockRecognizer(text: string): Recognizer {
  return {
    status: () => ({ available: true, detail: `模拟识别 / mock: "${text}"` }),
    async transcribe(wav, signal) { signal.throwIfAborted(); wavSeconds(wav); return text },
  }
}
