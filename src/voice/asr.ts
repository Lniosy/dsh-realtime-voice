import type { Capability } from '../protocol.ts'

/** Whole-segment recognizer. An empty string means no speech was recognised. */
export interface Recognizer {
  status(): Capability
  transcribe(wav: Uint8Array, signal: AbortSignal): Promise<string>
}
