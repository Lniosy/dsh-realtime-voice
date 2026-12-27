/** Session state machine: orders transcripts, replaces or stops the running instruction, and owns confirmations. */
import { randomUUID } from 'node:crypto'
import { runFast, skipFastPath, type CachedView } from './agent/fast.ts'
import { runInstruction, type DecideRequest, type Decision, type DesktopRunner, type LoopResult, type PastRun } from './agent/loop.ts'
import type { BrowserBackend } from './browser/types.ts'
import type { Config } from './config.ts'
import type { FastDesktop } from './desktop/fast-types.ts'
import type { Access, Capability, ConfirmRequest, EntryKind, EntryStatus, InstructionTiming, LogEntry, Phase, SessionChoice, Target, VoiceState } from './protocol.ts'
import { VoiceError, clip, errorText } from './util.ts'
import type { Recognizer } from './voice/asr.ts'

const MAX_ENTRIES = 200
const MAX_HISTORY = 6
const MAX_TIMINGS = 20
/** A panel that reloads reconnects well within this time. */
const DISCONNECT_GRACE_MS = 5000

const STOP = /^(停|停下|停下来|停止|停一下|快停|别动|住手|取消|算了|stop|cancel|halt|abort)$/i
const APPROVE = /^(确认|确定|同意|允许|confirm|approve)$/i
const REJECT = /^(不|不要|不用|不行|不可以|拒绝|no|reject|deny)$/i

/** Strip punctuation that recognizers add, so short commands match exactly. */
const bare = (text: string): string => text.replace(/[\s。．.!！?？,，、~～…]+/g, '')

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`
const compactTiming = (timing: InstructionTiming): string => {
  const parts = [`${seconds(timing.totalMs)}`]
  if (timing.pauseMs > 0) parts.push(`停顿 ${(timing.pauseMs / 1000).toFixed(1)}`)
  if (timing.recognitionMs > 0) parts.push(`识别 ${(timing.recognitionMs / 1000).toFixed(1)}`)
  if (timing.observeMs > 0) parts.push(`观察 ${(timing.observeMs / 1000).toFixed(1)}`)
  if (timing.decideMs > 0) parts.push(`决策 ${(timing.decideMs / 1000).toFixed(1)}`)
  if (timing.actMs > 0) parts.push(`执行 ${(timing.actMs / 1000).toFixed(1)}`)
  return parts.join(' · ')
}

export interface ControllerDeps {
  readonly config: Pick<Config, 'target' | 'access' | 'vad' | 'loop' | 'confirm' | 'asr'>
  readonly recognizer: Recognizer
  readonly browsers: { readonly chromium: BrowserBackend; readonly ego: BrowserBackend }
  readonly desktop: DesktopRunner & { status(): Capability; sessions(): SessionChoice[] }
  readonly fast?: FastDesktop
  decide(request: DecideRequest, signal: AbortSignal): Promise<Decision>
}

interface Run {
  readonly controller: AbortController
  readonly source: 'panel' | 'tool'
  readonly settled: Promise<LoopResult>
}

interface Speculation {
  readonly id: string
  readonly controller: AbortController
  readonly recognition: Promise<string>
  dropped: boolean
  settled: boolean
  failed: boolean
  halted: boolean
  text: string
}

interface Clock {
  speechEndedAt: number
  pauseMs: number
  recognitionMs: number
  observeMs: number
  decideMs: number
  actMs: number
  path: string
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
  private probedOnce = false
  private publishQueued = false
  private disposed = false
  private speculation: Speculation | undefined
  private inflight = 0
  private prefetch: { promise: Promise<CachedView>; } | undefined
  private clock: Clock | undefined
  private timings: InstructionTiming[] = []
  /** Cleared by stop(), so a late commit cannot upload the sentence again. */
  private liveSpeech = true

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
      confirm: this.pending?.request ?? null, vad: this.deps.config.vad, speculative: this.deps.config.asr.speculative !== false,
      timings: this.timings,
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
    this.probedOnce = true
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
  speechStart(): void {
    this.liveSpeech = true
    this.setSpeaking(true)
    this.prefetchView()
  }

  /** The sound was not speech after all. */
  speechDiscard(): void { this.setSpeaking(false) }

  private prefetchView(): void {
    const fast = this.deps.fast
    if (!fast?.status().available) return
    const signal = this.epoch.signal
    this.prefetch = { promise: fast.observe(signal).then(view => ({ view, at: performance.now() })) }
    this.prefetch.promise.catch(() => { /* Used later if still fresh. */ })
  }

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

  /** Start recognition of a pause. The text is applied only after commit, except a stop word. */
  speculate(id: string, wav: Uint8Array): void {
    if (!this.liveSpeech || this.deps.config.asr.speculative === false) return
    if (this.inflight > 0) return
    const controller = new AbortController()
    const onStop = (): void => { controller.abort(this.epoch.signal.reason) }
    this.epoch.signal.addEventListener('abort', onStop, { once: true })
    this.inflight++
    const recognition = this.deps.recognizer.transcribe(wav, controller.signal)
    const spec: Speculation = { id, controller, recognition, dropped: false, settled: false, failed: false, halted: false, text: '' }
    this.speculation = spec
    recognition.then((text) => {
      spec.settled = true
      spec.text = text
      this.inflight--
      if (spec.dropped || controller.signal.aborted) return
      if (STOP.test(bare(text))) { spec.halted = true; this.command(text) }
    }, () => {
      spec.settled = true
      spec.failed = true
      this.inflight--
    })
  }

  /** Apply a committed speculation, or ask the panel for the full sentence when that request is missing or failed. */
  commitSpeculative(id: string, pauseMs = 0): Promise<boolean> {
    if (!this.liveSpeech) return Promise.resolve(false)
    const spec = this.speculation
    if (!spec || spec.id !== id || spec.dropped) return Promise.resolve(true)
    const { signal } = this.epoch
    this.transcribing++
    this.setSpeaking(false)
    this.publish()
    const ended = performance.now()
    let fallback = false
    const done = this.commits.then(async () => {
      try {
        const text = await spec.recognition
        if (signal.aborted || spec.dropped) return
        if (spec.failed) { fallback = true; return }
        if (spec.halted) return
        this.clock = { speechEndedAt: ended, pauseMs, recognitionMs: Math.max(0, performance.now() - ended), observeMs: 0, decideMs: 0, actMs: 0, path: 'slow' }
        if (bare(text) === '') this.log('notice', '没有听清 / nothing recognised')
        else this.command(text)
      } catch {
        fallback = !signal.aborted && !spec.dropped
      } finally {
        this.transcribing--
        if (this.speculation === spec) this.speculation = undefined
        this.releaseGate()
        this.publish()
      }
    })
    this.commits = done.then(() => {})
    return done.then(() => fallback)
  }

  /** Ignore a speculative result. The recognition itself is left running: aborting would kill the local worker. */
  dropSpeculative(id: string): void {
    const spec = this.speculation
    if (!spec || spec.id !== id) return
    spec.dropped = true
    this.speculation = undefined
  }

  /** Recognise one sentence. Recognition runs in parallel; results apply in the order they were spoken. */
  submitAudio(wav: Uint8Array, pauseMs = 0): Promise<void> {
    if (!this.liveSpeech) return Promise.resolve()
    const { signal } = this.epoch
    this.transcribing++
    this.setSpeaking(false)
    this.publish()
    const ended = performance.now()
    const recognition = this.deps.recognizer.transcribe(wav, signal)
    recognition.catch(() => { /* Handled in order below. */ })
    return this.commits = this.commits.then(async () => {
      try {
        const text = await recognition
        if (signal.aborted) return
        this.clock = { speechEndedAt: ended, pauseMs, recognitionMs: Math.max(0, performance.now() - ended), observeMs: 0, decideMs: 0, actMs: 0, path: 'slow' }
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

  private finishTiming(path: string): InstructionTiming {
    const clock = this.clock ?? { speechEndedAt: performance.now(), pauseMs: 0, recognitionMs: 0, observeMs: 0, decideMs: 0, actMs: 0, path }
    const timing: InstructionTiming = {
      path, pauseMs: clock.pauseMs, recognitionMs: clock.recognitionMs, observeMs: clock.observeMs,
      decideMs: clock.decideMs, actMs: clock.actMs, totalMs: Math.max(0, performance.now() - clock.speechEndedAt),
    }
    this.timings = [...this.timings, timing].slice(-MAX_TIMINGS)
    this.clock = undefined
    return timing
  }

  private report(kind: 'done' | 'notice', message: string, path: string): void {
    const timing = this.finishTiming(path)
    this.log(kind, `${message} · ${compactTiming(timing)}`)
  }

  private async cachedView(): Promise<CachedView | undefined> {
    const pending = this.prefetch
    this.prefetch = undefined
    if (!pending) return undefined
    try { return await pending.promise } catch { return undefined }
  }

  private async execute(instruction: string, source: Run['source'], signal: AbortSignal, previous: Promise<unknown> | undefined): Promise<LoopResult> {
    // Backends stop promptly on abort; waiting for them keeps two instructions from acting at once.
    await previous?.catch(() => {})
    const steps: string[] = []
    const remember = (outcome: string): void => { this.history = [...this.history, { instruction, outcome, steps: [...steps] }].slice(-MAX_HISTORY) }
    const clock = this.clock ?? { speechEndedAt: performance.now(), pauseMs: 0, recognitionMs: 0, observeMs: 0, decideMs: 0, actMs: 0, path: 'slow' }
    this.clock = clock
    try {
      signal.throwIfAborted()
      const fast = this.deps.fast
      const wantFast = source === 'panel' && fast?.status().available === true && (this.target === 'auto' || this.target === 'desktop')
        && !skipFastPath(instruction)
      if (wantFast && fast) {
        const access = this.access
        const confirm = access === 'full' ? { browser: 'never', desktop: 'never' } as const : this.deps.config.confirm
        const cached = await this.cachedView()
        const apps = fast.apps(signal)
        const outcome = await runFast(instruction, access, fast, this.deps.desktop, {
          gate: (abort) => this.gate(abort),
          phase: (phase) => { if (!signal.aborted) { this.loopPhase = phase; this.publish() } },
          action: (text) => {
            const id = this.log('action', text, 'running')
            return (status: Exclude<EntryStatus, 'running'>, detail?: string) => { this.settleEntry(id, status, detail) }
          },
          decide: async (request, abort) => {
            const started = performance.now()
            try { return await this.deps.decide(request, abort) }
            finally { clock.decideMs += performance.now() - started }
          },
        }, signal, cached, apps)
        clock.observeMs += outcome.timing.observeMs
        clock.actMs += outcome.timing.actMs
        if (outcome.kind === 'done') {
          remember(`done: ${outcome.message}`)
          this.report('done', outcome.message, 'fast')
          return { completed: true, steps, message: outcome.message }
        }
        if (outcome.kind === 'handover' && outcome.to === 'desktop') {
          const actAt = performance.now()
          const message = await this.deps.desktop.run(instruction, {
            gate: (abort) => this.gate(abort),
            confirm: async (request, abort) => await this.confirm(request, abort) !== false,
            action: (text) => {
              const id = this.log('action', text, 'running')
              return (status: Exclude<EntryStatus, 'running'>, detail?: string) => { this.settleEntry(id, status, detail) }
            },
            policy: confirm.desktop, access,
          }, signal)
          clock.actMs += performance.now() - actAt
          remember(`done: ${message}`)
          this.report('done', message, 'handover-desktop')
          return { completed: true, steps, message }
        }
        if (outcome.kind === 'handover' && outcome.to === 'browser') {
          const { browser } = await this.route(source, true)
          if (!browser) throw new VoiceError('UNAVAILABLE', 'Browser control is not available', true)
          const options = { ...this.deps.config.loop, confirmBrowser: confirm.browser, confirmDesktop: confirm.desktop, access, platform: process.platform }
          const result = await runInstruction(instruction, this.history, {
            decide: this.deps.decide, browser, gate: (abort) => this.gate(abort),
            confirm: async (request, abort) => await this.confirm(request, abort) !== false,
            phase: (phase) => { if (!signal.aborted) { this.loopPhase = phase; this.publish() } },
            action: (text) => {
              const id = this.log('action', text, 'running')
              return (status: Exclude<EntryStatus, 'running'>, detail?: string) => { this.settleEntry(id, status, detail) }
            },
          }, options, signal, steps)
          remember(result.completed ? `done: ${result.message}` : `not completed: ${result.message}`)
          this.report(result.completed ? 'done' : 'notice', result.message, 'handover-browser')
          return result
        }
        if (outcome.acted) {
          remember(`failed: ${outcome.message}`)
          this.report('notice', outcome.message || '操作失败 / action failed', 'fast')
          return { completed: false, steps, message: outcome.message }
        }
      }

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
      const decide = async (request: DecideRequest, abort: AbortSignal): Promise<Decision> => {
        const started = performance.now()
        try { return await this.deps.decide(request, abort) }
        finally { clock.decideMs += performance.now() - started }
      }
      // With only the desktop selected there is nothing to route, so the session gets the instruction at once.
      const actAt = performance.now()
      const result = desktop && !browser
        ? { completed: true, steps, message: await desktop.run(instruction, { ...hooks, policy: confirm.desktop, access }, signal) }
        : await runInstruction(instruction, this.history, { decide, browser, desktop, ...hooks }, options, signal, steps)
      clock.actMs += desktop && !browser ? performance.now() - actAt : 0
      remember(result.completed ? `done: ${result.message}` : `not completed: ${result.message}`)
      this.report(result.completed ? 'done' : 'notice', result.message, desktop && !browser ? 'desktop' : 'slow')
      return result
    } catch (error) {
      if (signal.aborted) {
        remember('interrupted')
        this.log('notice', `已中断：${errorText(signal.reason)}`)
        throw signal.reason
      }
      remember(`failed: ${errorText(error)}`)
      this.clock = undefined
      this.log('error', errorText(error))
      throw error
    }
  }

  /** Choose backends for the selected target, with a clear reason when it cannot be used. */
  private async route(source: Run['source'], browserOnly = false): Promise<{ browser?: BrowserBackend; desktop?: DesktopRunner }> {
    const stale = !this.probedOnce
      || (this.target === 'chromium' && !this.probed.chromium.available)
      || (this.target === 'ego' && !this.probed.ego.available)
      || (this.target === 'auto' && !this.probed.chromium.available && !this.probed.ego.available)
      || (browserOnly && !this.probed.chromium.available && !this.probed.ego.available)
    if (stale) await this.refresh()
    else void this.refresh()
    const { chromium, ego } = this.deps.browsers
    // The session that called the tool is busy with that call, so it cannot lend its desktop permissions.
    const desktop = source === 'tool' ? { available: false, detail: 'Agents use cua_run_code directly for desktop control' } : this.deps.desktop.status()
    const need = (capability: Capability): void => { if (!capability.available) throw new VoiceError('UNAVAILABLE', capability.detail, true) }
    if (browserOnly) {
      const browser = this.probed.chromium.available ? chromium : this.probed.ego.available ? ego : undefined
      if (!browser) throw new VoiceError('UNAVAILABLE', `${this.probed.chromium.detail}；${this.probed.ego.detail}`, true)
      return { browser }
    }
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
    this.speculation = undefined
    this.prefetch = undefined
    this.liveSpeech = false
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
    await Promise.all([this.deps.browsers.chromium.dispose(), this.deps.browsers.ego.dispose(), this.deps.fast?.dispose() ?? Promise.resolve()])
  }
}
