/** Panel state that outlives the panel component, so the microphone stays on while another view is open. */
import { BASE_PATH, type Access, type Target, type VadSettings, type VoiceState } from '../protocol.ts'
import { openMicrophone, type Microphone } from './mic.ts'

export interface ClientState {
  readonly voice: VoiceState | null
  readonly connected: boolean
  readonly mic: 'off' | 'starting' | 'on'
  readonly heard: boolean
  readonly silenceMs: number | null
  readonly error: string | null
}

const SILENCE_KEY = 'dsh-realtime-voice.silenceMs'

function savedSilence(): number | null {
  try {
    const value = Number(localStorage.getItem(SILENCE_KEY))
    return value >= 300 && value <= 2000 ? value : null
  } catch { return null }
}

export class VoiceClient {
  private state: ClientState = { voice: null, connected: false, mic: 'off', heard: false, silenceMs: savedSilence(), error: null }
  private readonly listeners = new Set<() => void>()
  private events: EventSource | undefined
  private microphone: Microphone | undefined
  private opening: AbortController | undefined
  /** Speech events and sentences reach the host in the order they happened. */
  private outbox: Promise<void> = Promise.resolve()
  private levelListener: ((level: number) => void) | undefined

  readonly getSnapshot = (): ClientState => this.state
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private set(patch: Partial<ClientState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  /** Speech probability arrives about 30 times a second, so it bypasses React state. */
  onLevel(listener: ((level: number) => void) | undefined): void { this.levelListener = listener }

  connect(): void {
    this.events = new EventSource(`${BASE_PATH}/api/events`)
    this.events.onmessage = (event) => { this.set({ voice: JSON.parse(event.data as string) as VoiceState, connected: true }) }
    this.events.onerror = () => {
      this.set({ connected: false })
      // EventSource gives up after an HTTP error, for example while DSH restarts.
      if (this.events?.readyState === EventSource.CLOSED) {
        const closed = this.events
        setTimeout(() => { if (this.events === closed) this.connect() }, 3000)
      }
    }
  }

  async dispose(): Promise<void> {
    this.events?.close()
    this.events = undefined
    await this.stopMic()
    this.listeners.clear()
  }

  private async post(path: string, body: unknown): Promise<void> {
    const audio = body instanceof Uint8Array
    const response = await fetch(`${BASE_PATH}/api/${path}`, {
      method: 'POST', headers: { 'content-type': audio ? 'audio/wav' : 'application/json' },
      body: audio ? body as Uint8Array<ArrayBuffer> : JSON.stringify(body),
    })
    if (response.ok) return
    const detail = await response.json().catch(() => null) as { error?: string } | null
    throw new Error(detail?.error ?? `HTTP ${response.status}`)
  }

  private send(path: string, body: unknown): void {
    this.outbox = this.outbox.then(() => this.post(path, body)).catch((error: unknown) => { this.fail(error) })
  }

  private fail(error: unknown): void { this.set({ error: error instanceof Error ? error.message : String(error) }) }

  private settings(): VadSettings {
    const vad = this.state.voice?.vad ?? { silenceMs: 800, minSpeechMs: 250, maxSegmentMs: 30_000, speechThreshold: 0.5 }
    return { ...vad, silenceMs: this.state.silenceMs ?? vad.silenceMs }
  }

  async startMic(): Promise<void> {
    if (this.state.mic !== 'off') return
    const opening = new AbortController()
    this.opening = opening
    this.set({ mic: 'starting', error: null })
    try {
      const microphone = await openMicrophone(this.settings(), {
        onSpeechStart: () => { this.set({ heard: true }); this.send('speech', { event: 'start' }) },
        onDiscard: () => { this.set({ heard: false }); this.send('speech', { event: 'discard' }) },
        onSentence: (wav) => { this.set({ heard: false }); this.send('audio', wav) },
        onLevel: (level) => { this.levelListener?.(level) },
        onEnded: () => { this.set({ error: 'mic-ended' }); void this.stopMic() },
      }, opening.signal)
      if (opening.signal.aborted) { await microphone.close(); return }
      this.microphone = microphone
      microphone.configure(this.settings())
      this.set({ mic: 'on' })
    } catch (error) {
      if (opening.signal.aborted) return
      const name = error instanceof DOMException ? error.name : ''
      this.set({ mic: 'off', error: name === 'NotAllowedError' ? 'mic-denied' : name === 'NotFoundError' ? 'mic-missing'
        : error instanceof Error ? error.message : String(error) })
    }
  }

  async stopMic(): Promise<void> {
    this.opening?.abort()
    this.opening = undefined
    const { microphone } = this
    this.microphone = undefined
    const speaking = this.state.heard
    this.set({ mic: 'off', heard: false })
    this.levelListener?.(0)
    if (speaking) this.send('speech', { event: 'discard' })
    await microphone?.close().catch((error: unknown) => { this.fail(error) })
  }

  setSilence(silenceMs: number): void {
    try { localStorage.setItem(SILENCE_KEY, String(silenceMs)) } catch { /* Private windows keep the value for this page only. */ }
    this.set({ silenceMs })
    this.microphone?.configure(this.settings())
  }

  /** Stop bypasses the outbox: it must not wait for an upload in progress. */
  stop(): void { void this.post('stop', {}).catch((error: unknown) => { this.fail(error) }) }
  answer(id: string, answer: boolean | string): void { void this.post('confirm', { id, answer }).catch((error: unknown) => { this.fail(error) }) }
  say(text: string): void { this.send('text', { text }) }
  choose(patch: { target?: Target; access?: Access; sessionId?: string | null }): void { void this.post('settings', patch).catch((error: unknown) => { this.fail(error) }) }
  clearError(): void { this.set({ error: null }) }
}
