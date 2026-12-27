/** Local, low-latency desktop access used by the fast path. */
export interface FastElement { readonly id: number; readonly role: string; readonly text: string; readonly source: 'ax' | 'ocr'; readonly editable: boolean; readonly box: readonly [number, number, number, number] }
export interface FastView { readonly id: string; readonly app: string; readonly bundleId: string; readonly title: string; readonly elements: readonly FastElement[] }
export interface InstalledApp { readonly name: string; readonly bundleId: string; readonly names: readonly string[] }
export interface FastDesktop {
  status(): { available: boolean; detail: string }
  apps(signal: AbortSignal): Promise<readonly InstalledApp[]>
  open(bundleId: string, signal: AbortSignal): Promise<void>
  observe(signal: AbortSignal): Promise<FastView>
  /** Rejects with VoiceError code STALE_VIEW, without acting, if the target is no longer what the view showed. */
  click(viewId: string, elementId: number, options: { double?: boolean; right?: boolean }, signal: AbortSignal): Promise<void>
  /** Types into elementId, or the focused field of the viewed app when undefined. */
  type(viewId: string, elementId: number | undefined, text: string, enter: boolean, signal: AbortSignal): Promise<void>
  key(viewId: string, combo: string, signal: AbortSignal): Promise<void>
  scroll(viewId: string, lines: number, signal: AbortSignal): Promise<void>
  dispose(): Promise<void>
}
