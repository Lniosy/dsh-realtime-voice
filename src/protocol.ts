/** Wire types shared by the host plugin and the browser panel. */

export const PLUGIN_NAME = 'dsh-realtime-voice'
export const BASE_PATH = `/${PLUGIN_NAME}`

/** `auto` offers the browser and, when the host has it, desktop control. */
export type Target = 'auto' | 'chromium' | 'ego' | 'desktop'
export const TARGETS: readonly Target[] = ['auto', 'chromium', 'ego', 'desktop']

/** `full` acts without asking; `ask` applies the `confirm` rules. */
export type Access = 'full' | 'ask'
export const ACCESS: readonly Access[] = ['full', 'ask']

export type Phase = 'idle' | 'transcribing' | 'thinking' | 'acting' | 'confirming'

export type EntryKind = 'utterance' | 'action' | 'done' | 'notice' | 'error'
export type EntryStatus = 'running' | 'ok' | 'failed' | 'interrupted'

/** One row of the action stream. Rows update in place by `id`. */
export interface LogEntry {
  readonly id: number
  readonly at: number
  readonly kind: EntryKind
  readonly text: string
  readonly status?: EntryStatus
}

/** A risky action waiting for an explicit decision. */
export interface ConfirmRequest {
  readonly id: string
  readonly summary: string
  readonly reason: string
  readonly detail?: string
  /** Answers offered instead of confirm and cancel; the last one refuses. */
  readonly choices?: readonly { readonly id: string; readonly label: string }[]
}

export interface Capability {
  readonly available: boolean
  readonly detail: string
}

export interface SessionChoice {
  readonly id: string
  readonly busy: boolean
}

/** Segmentation limits the panel applies; the user may change `silenceMs` locally. */
export interface VadSettings {
  readonly silenceMs: number
  readonly minSpeechMs: number
  readonly maxSegmentMs: number
  readonly speechThreshold: number
}

/** Per-instruction timings. No transcript or window text is stored here. */
export interface InstructionTiming {
  readonly path: string
  readonly pauseMs: number
  readonly recognitionMs: number
  readonly observeMs: number
  readonly decideMs: number
  readonly actMs: number
  readonly totalMs: number
}

/** Complete state pushed to every panel after each change. */
export interface VoiceState {
  readonly phase: Phase
  readonly target: Target
  readonly access: Access
  /** Session whose Agent owns desktop permissions; null follows the newest one. */
  readonly sessionId: string | null
  readonly sessions: readonly SessionChoice[]
  readonly entries: readonly LogEntry[]
  readonly confirm: ConfirmRequest | null
  readonly capabilities: {
    readonly asr: Capability
    readonly chromium: Capability
    readonly ego: Capability
    readonly desktop: Capability
    /** Absent while a page newer than the running host is open, until DSH restarts. */
    readonly fast?: Capability
  }
  readonly vad: VadSettings
  /** When true, the panel may upload a sentence early and later commit or drop it. */
  readonly speculative: boolean
  /** Last 20 instruction timings, without any spoken or observed text. */
  readonly timings: readonly InstructionTiming[]
}
