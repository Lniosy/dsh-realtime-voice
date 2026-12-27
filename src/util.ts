/** Error carrying a stable code. `fatal` ends the current instruction instead of letting the model retry. */
export class VoiceError extends Error {
  constructor(readonly code: string, message: string, readonly fatal = false) {
    super(message)
    this.name = 'VoiceError'
  }
}

export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return redact(text).slice(0, 600)
}

/** Remove credential-shaped text before it reaches the panel, the model or a log. */
export function redact(text: string): string {
  return text
    .replace(/\b(sk|key|tok)-[A-Za-z0-9_-]{8,}/gi, '$1-***')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
}

export function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/** Drop complete reasoning blocks that some models leave in ordinary text. Unclosed tags stay, so a real answer is kept. */
export function stripThinking(text: string): string {
  return text.replace(/<(thinking|think)>[\s\S]*?<\/\1>/gi, '').trim()
}

/** Reject as soon as `signal` aborts, whether or not `work` honours it. */
export async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => { reject(signal.reason as Error) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([work, aborted]) }
  finally { if (onAbort) signal.removeEventListener('abort', onAbort) }
}

export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try { await abortable(new Promise<void>((resolve) => { timer = setTimeout(resolve, ms) }), signal) }
  finally { clearTimeout(timer) }
}
