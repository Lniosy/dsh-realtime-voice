/** Session state machine: orders transcripts, replaces or stops the running instruction, and owns confirmations. */
import { randomUUID } from 'node:crypto'
import { runInstruction, type DecideRequest, type Decision, type DesktopRunner, type LoopResult, type PastRun } from './agent/loop.ts'
import type { BrowserBackend } from './browser/types.ts'
import type { Config } from './config.ts'
import type { Access, Capability, ConfirmRequest, EntryKind, EntryStatus, LogEntry, Phase, SessionChoice, Target, VoiceState } from './protocol.ts'
import { VoiceError, clip, errorText } from './util.ts'
import type { Recognizer } from './voice/asr.ts'

const MAX_ENTRIES = 200
const MAX_HISTORY = 6
/** A panel that reloads reconnects well within this time. */
const DISCONNECT_GRACE_MS = 5000

const STOP = /^(停|停下|停下来|停止|停一下|快停|别动|住手|取消|算了|stop|cancel|halt|abort)$/i
const APPROVE = /^(确认|确定|同意|允许|confirm|approve)$/i
const REJECT = /^(不|不要|不用|不行|不可以|拒绝|no|reject|deny)$/i

/** Strip punctuation that recognizers add, so short commands match exactly. */
const bare = (text: string): string => text.replace(/[\s。．.!！?？,，、~～…]+/g, '')

export interface ControllerDeps {
  readonly config: Pick<Config, 'target' | 'access' | 'vad' | 'loop' | 'confirm' | 'asr'>
  readonly recognizer: Recognizer
  readonly browsers: { readonly chromium: BrowserBackend; readonly ego: BrowserBackend }
  readonly desktop: DesktopRunner & { status(): Capability; sessions(): SessionChoice[] }
  decide(request: DecideRequest, signal: AbortSignal): Promise<Decision>
}

interface Run {
  readonly controller: AbortController
  readonly source: 'panel' | 'tool'
  readonly settled: Promise<LoopResult>
}

/** false refuses; a string is the id of the chosen answer. */
type Answer = boolean | string

type Listener = (state: VoiceState) => void

export class VoiceController {
  private readonly listeners = new Set<Listener>()
  private entries: LogEntry[] = []
  private nextEntry = 1
  private target: Target
  private access: Access
  private session: string | null = null
  private loopPhase: 'thinking' | 'acting' | undefined
  private run: Run | undefined
  private history: PastRun[] = []
  private pending: { request: ConfirmRequest; settle: (answer: Answer) => void } | undefined
  private speaking = false
  private speakingTimer: NodeJS.Timeout | undefined
  private transcribing = 0
  /** Aborted by stop(), so speech still being recognised cannot start work afterwards. */
  private epoch = new AbortController()
  private commits: Promise<void> = Promise.resolve()
  private readonly gateWaiters = new Set<() => void>()
  private disconnectTimer: NodeJS.Timeout | undefined
  private probed: { chromium: Capability; ego: Capability } = {
    chromium: { available: false, detail: '…' }, ego: { available: false, detail: '…' } }
  private publishQueued = false
  private disposed = false

  constructor(private readonly deps: ControllerDeps) {
    this.target = deps.config.target
    this.access = deps.config.access
    void this.refresh()
  }

  get selectedSession(): string | null { return this.session }

  // ── state ────────────────────────────────────────────────────────────────

  state(): VoiceState {
    const phase: Phase = this.pending ? 'confirming' : this.run ? this.loopPhase ?? 'thinking' : this.transcribing > 0 ? 'transcribing' : 'idle'
    return {
      phase, target: this.target, access: this.access, sessionId: this.session, sessions: this.deps.desktop.sessions(), entries: this.entries,
      confirm: this.pending?.request ?? null, vad: this.deps.config.vad,
      capabilities: { asr: this.deps.recognizer.status(), ...this.probed, desktop: this.deps.desktop.status() },
    }
  }

  /** Follow state changes. The disposer of the last panel stops the work that panel started. */
  subscribe(listener: Listener): () => void {
    clearTimeout(this.disconnectTimer)
    this.listeners.add(listener)
    listener(this.state())
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size > 0 || this.disposed) return
      this.disconnectTimer = setTimeout(() => {
        this.setSpeaking(false)
        if (this.run?.source === 'panel' || this.transcribing > 0) this.stop('面板已断开 / the panel disconnected')
        else this.pending?.settle(false)
      }, DISCONNECT_GRACE_MS)
      this.disconnectTimer.unref()
    }
  }

  async refresh(): Promise<void> {
    const probe = async (backend: BrowserBackend): Promise<Capability> => {
      try { return await backend.probe() } catch (error) { return { available: false, detail: errorText(error) } }
    }
    const [chromium, ego] = await Promise.all([probe(this.deps.browsers.chromium), probe(this.deps.browsers.ego)])
    this.probed = { chromium, ego }
    this.publish()
  }

  /** A DSH session appeared, ended, or changed between idle and running. */
  sessionsChanged(): void {
    // Registrations that follow the event, such as Computer Use tools, settle within the same turn of the loop.
    setImmediate(() => { this.publish() })
  }

  private publish(): void {
    if (this.publishQueued || this.disposed) return
    this.publishQueued = true
    queueMicrotask(() => {
      this.publishQueued = false
      if (this.disposed) return
      const state = this.state()
      for (const listener of this.listeners) listener(state)
    })
  }

  private log(kind: EntryKind, text: string, status?: EntryStatus): number {
    const id = this.nextEntry++
    this.entries = [...this.entries, { id, at: Date.now(), kind, text: clip(text, 1000), ...status ? { status } : {} }].slice(-MAX_ENTRIES)
    this.publish()
    return id
  }

  private settleEntry(id: number, status: EntryStatus, detail?: string): void {
    this.entries = this.entries.map(entry => entry.id === id
      ? { ...entry, status, text: detail ? `${entry.text} — ${clip(detail, 400)}` : entry.text } : entry)
    this.publish()
  }

  configure(patch: { target?: Target; access?: Access; sessionId?: string | null }): void {
    if (patch.target !== undefined) this.target = patch.target
    if (patch.access !== undefined) this.access = patch.access
    if (patch.sessionId !== undefined) this.session = patch.sessionId
    this.publish()
  }

  // ── speech ───────────────────────────────────────────────────────────────

  /** The user began to speak: hold the next action until the sentence is understood. */
  speechStart(): void { this.setSpeaking(true) }

  /** The sound was not speech after all. */
  speechDiscard(): void { this.setSpeaking(false) }

  private setSpeaking(value: boolean): void {
    this.speaking = value
    clearTimeout(this.speakingTimer)
    if (value) {
      // A panel that dies mid-sentence must not hold the loop forever.
      this.speakingTimer = setTimeout(() => { this.setSpeaking(false) }, this.deps.config.vad.maxSegmentMs + 5000)
      this.speakingTimer.unref()
    }
    this.releaseGate()
  }

  private releaseGate(): void {
    if (this.speaking || this.transcribing > 0) return
    for (const resolve of this.gateWaiters) resolve()
    this.gateWaiters.clear()
  }

  private async gate(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    while (this.speaking || this.transcribing > 0) {
      await new Promise<void>((resolve, reject) => {
        const open = (): void => { signal.removeEventListener('abort', onAbort); resolve() }
        const onAbort = (): void => { this.gateWaiters.delete(open); reject(signal.reason as Error) }
        signal.addEventListener('abort', onAbort, { once: true })
        this.gateWaiters.add(open)
      })
      signal.throwIfAborted()
    }
  }

  /** Recognise one sentence. Recognition runs in parallel; results apply in the order they were spoken. */
  submitAudio(wav: Uint8Array): Promise<void> {
    const { signal } = this.epoch
    this.transcribing++
    this.setSpeaking(false)
    this.publish()
    const recognition = this.deps.recognizer.transcribe(wav, signal)
    recognition.catch(() => { /* Handled in order below. */ })
    return this.commits = this.commits.then(async () => {
      try {
        const text = await recognition
        if (signal.aborted) return
        if (bare(text) === '') this.log('notice', '没有听清 / nothing recognised')
        else this.command(text)
      } catch (error) {
        if (!signal.aborted) this.log('error', errorText(error))
      } finally {
        this.transcribing--
        this.releaseGate()
        this.publish()
      }
    })
  }

  // ── instructions ─────────────────────────────────────────────────────────

  /** Apply one utterance: a stop word, an answer to the open confirmation, or a new instruction. */
  command(input: string): void {
    const text = clip(input.trim(), 2000)
    const word = bare(text)
    if (word === '') return
    if (STOP.test(word)) { this.log('utterance', text); this.stop('用户喊停 / stopped by the user'); return }
    if (this.pending) {
      if (REJECT.test(word)) { this.log('utterance', text); this.pending.settle(false); return }
      if (APPROVE.test(word)) {
        this.log('utterance', text)
        if (this.deps.config.confirm.byVoice && !this.pending.request.choices) this.pending.settle(true)
        else this.log('notice', '请在面板中点击确认 / confirm in the panel')
        return
      }
    }
    void this.start(text, 'panel').settled.catch(() => { /* Reported in the action stream. */ })
  }

  /** Run an instruction on behalf of an Agent. Aborting `signal` stops only this instruction. */
  async runForTool(instruction: string, signal: AbortSignal): Promise<LoopResult> {
    signal.throwIfAborted()
    if (this.run) throw new VoiceError('BUSY', 'Another voice instruction is running')
    const run = this.start(clip(instruction, 2000), 'tool')
    const onAbort = (): void => { run.controller.abort(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    try { return await run.settled } finally { signal.removeEventListener('abort', onAbort) }
  }

  private start(instruction: string, source: Run['source']): Run {
    const previous = this.run
    previous?.controller.abort(new VoiceError('SUPERSEDED', '被新指令打断 / replaced by a new instruction'))
    this.pending?.settle(false)
    this.log('utterance', source === 'tool' ? `[Agent] ${instruction}` : instruction)
    const controller = new AbortController()
    const run: Run = { controller, source, settled: this.execute(instruction, source, controller.signal, previous?.settled) }
    this.run = run
    this.loopPhase = 'thinking'
    this.publish()
    const clear = (): void => { if (this.run === run) { this.run = undefined; this.loopPhase = undefined; this.publish() } }
    run.settled.then(clear, clear)
    return run
  }

  private async execute(instruction: string, source: Run['source'], signal: AbortSignal, previous: Promise<unknown> | undefined): Promise<LoopResult> {
    // Backends stop promptly on abort; waiting for them keeps two instructions from acting at once.
    await previous?.catch(() => {})
    const steps: string[] = []
    const remember = (outcome: string): void => { this.history = [...this.history, { instruction, outcome, steps: [...steps] }].slice(-MAX_HISTORY) }
    try {
      signal.throwIfAborted()
      const { browser, desktop } = await this.route(source)
      signal.throwIfAborted()
      const { loop } = this.deps.config
      // Fixed for the whole instruction: a switch in the panel applies from the next one.
      const access = this.access
      const confirm = access === 'full' ? { browser: 'never', desktop: 'never' } as const : this.deps.config.confirm
      const hooks = {
        gate: (abort: AbortSignal) => this.gate(abort),
        confirm: async (request: Omit<ConfirmRequest, 'id'>, abort: AbortSignal) => await this.confirm(request, abort) !== false,
        phase: (phase: 'thinking' | 'acting') => { if (!signal.aborted) { this.loopPhase = phase; this.publish() } },
        action: (text: string) => {
          const id = this.log('action', text, 'running')
          return (status: Exclude<EntryStatus, 'running'>, detail?: string) => { this.settleEntry(id, status, detail) }
        },
      }
      const options = { ...loop, confirmBrowser: confirm.browser, confirmDesktop: confirm.desktop, access, platform: process.platform }
      // With only the desktop selected there is nothing to route, so the session gets the instruction at once.
      const result = desktop && !browser
        ? { completed: true, steps, message: await desktop.run(instruction, { ...hooks, policy: confirm.desktop, access }, signal) }
        : await runInstruction(instruction, this.history, { decide: this.deps.decide, browser, desktop, ...hooks }, options, signal, steps)
      remember(result.completed ? `done: ${result.message}` : `not completed: ${result.message}`)
      this.log(result.completed ? 'done' : 'notice', result.message)
      return result
    } catch (error) {
      if (signal.aborted) {
        remember('interrupted')
        this.log('notice', `已中断：${errorText(signal.reason)}`)
        throw signal.reason
      }
      remember(`failed: ${errorText(error)}`)
      this.log('error', errorText(error))
      throw error
    }
  }

  /** Choose backends for the selected target, with a clear reason when it cannot be used. */
  private async route(source: Run['source']): Promise<{ browser?: BrowserBackend; desktop?: DesktopRunner }> {
    await this.refresh()
    const { chromium, ego } = this.deps.browsers
    // The session that called the tool is busy with that call, so it cannot lend its desktop permissions.
    const desktop = source === 'tool' ? { available: false, detail: 'Agents use cua_run_code directly for desktop control' } : this.deps.desktop.status()
    const need = (capability: Capability): void => { if (!capability.available) throw new VoiceError('UNAVAILABLE', capability.detail, true) }
    switch (this.target) {
      case 'chromium': need(this.probed.chromium); return { browser: chromium }
      case 'ego': need(this.probed.ego); return { browser: ego }
      case 'desktop': need(desktop); return { desktop: this.deps.desktop }
      case 'auto': {
        const browser = this.probed.chromium.available ? chromium : this.probed.ego.available ? ego : undefined
        if (!browser && !desktop.available) throw new VoiceError('UNAVAILABLE', `${this.probed.chromium.detail}；${desktop.detail}`, true)
        return { ...browser ? { browser } : {}, ...desktop.available ? { desktop: this.deps.desktop } : {} }
      }
    }
  }

  // ── safety ───────────────────────────────────────────────────────────────

  private async confirm(request: Omit<ConfirmRequest, 'id'>, signal: AbortSignal): Promise<Answer> {
    if (this.listeners.size === 0) {
      this.log('notice', '没有打开的面板可供确认，已拒绝 / no panel is open to confirm')
      return false
    }
    return await new Promise<Answer>((resolve, reject) => {
      const finish = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (this.pending === pending) this.pending = undefined
        this.publish()
      }
      const pending = { request: { ...request, id: randomUUID() }, settle: (answer: Answer) => { finish(); resolve(answer) } }
      const onAbort = (): void => { finish(); reject(signal.reason as Error) }
      const timer = setTimeout(() => {
        this.log('notice', '确认超时，已取消 / confirmation timed out')
        pending.settle(false)
      }, this.deps.config.confirm.timeoutMs)
      signal.addEventListener('abort', onAbort, { once: true })
      this.pending = pending
      this.publish()
    })
  }

  /** Put a question of the host to the user. Undefined when no panel is open, so the host can ask elsewhere. */
  async choose(request: Omit<ConfirmRequest, 'id'>, signal: AbortSignal): Promise<string | undefined> {
    if (this.listeners.size === 0) return undefined
    const answer = await this.confirm(request, signal)
    return typeof answer === 'string' ? answer : request.choices?.at(-1)?.id
  }

  /** @returns false when the request is no longer open or does not offer this answer. */
  answer(id: string, answer: Answer): boolean {
    const { pending } = this
    if (pending?.request.id !== id) return false
    const { choices } = pending.request
    // Requests with choices need an explicit one; plain requests accept only yes or no.
    if (choices ? answer !== false && !choices.some(choice => choice.id === answer) : typeof answer === 'string') return false
    pending.settle(answer)
    return true
  }

  /** Emergency stop: abort the instruction, the open confirmation and all speech still being recognised. */
  stop(reason = '已急停 / stopped'): void {
    const error = new VoiceError('STOPPED', reason)
    this.epoch.abort(error)
    this.epoch = new AbortController()
    this.setSpeaking(false)
    this.run?.controller.abort(error)
    this.publish()
  }

  async dispose(): Promise<void> {
    this.stop('插件已卸载 / the plugin was unloaded')
    this.disposed = true
    clearTimeout(this.disconnectTimer)
    this.listeners.clear()
    await this.run?.settled.catch(() => {})
    await Promise.all([this.deps.browsers.chromium.dispose(), this.deps.browsers.ego.dispose()])
  }
}
