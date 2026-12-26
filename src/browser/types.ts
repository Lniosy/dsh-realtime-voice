import type { BrowserAction, ElementFacts } from '../agent/actions.ts'
import type { Capability } from '../protocol.ts'

/** One controllable browser. Every method stops promptly when its signal aborts. */
export interface BrowserBackend {
  readonly id: 'chromium' | 'ego'
  /** Check availability without opening a browser. */
  probe(): Promise<Capability>
  /** Called once per instruction, before any other operation. */
  begin(): void
  /** Text snapshot with element refs, or undefined while no page is open. */
  snapshot(signal: AbortSignal): Promise<string | undefined>
  /** Facts about the element the action affects; undefined when it affects none. */
  inspect(action: BrowserAction, signal: AbortSignal): Promise<ElementFacts | undefined>
  perform(action: BrowserAction, signal: AbortSignal): Promise<void>
  dispose(): Promise<void>
}
