/**
 * Action layer imported by desktop programs inside `cua_run_code`.
 *
 * Models are good at deciding what to press and poor at the bookkeeping around it: stale snapshots, lost focus, system
 * dialogs that reject pointer input. These helpers do the bookkeeping. They only call the `cua` object they are given,
 * so every operation still passes the permission checks of DSH and of this plugin.
 */

type Bounds = readonly [number, number, number, number]
interface WindowInfo { windowId: string; title: string; isOnScreen: boolean; bounds: { x: number; y: number; width: number; height: number } }
interface Shot { width: number; height: number }
interface Surface {
  getAccessibilityTree(options?: object): Promise<string>
  invoke(id: string): Promise<{ dispatched: boolean }>
  setValue(id: string, value: string): Promise<unknown>
}
interface Win extends Surface {
  windowId: string
  getScreenshot(): Promise<Shot>
  click(target: string | [number, number], options?: object): Promise<unknown>
  scroll(options: object): Promise<unknown>
  drag(from: [number, number], to: [number, number]): Promise<unknown>
}
export interface App extends Surface {
  activate(): Promise<unknown>
  show(): Promise<unknown>
  getWindows(): Promise<WindowInfo[]>
  getWindow(id: string): Promise<Win>
  paste(text: string): Promise<unknown>
  typeText(text: string): Promise<unknown>
  pressKey(key: string, modifiers?: string[]): Promise<unknown>
}
export interface Cua { getApp(name: string): Promise<App>; findApps(query: string): Promise<{ id: string; displayName: string }[]> }

export interface Element {
  readonly id: string
  readonly role: string
  readonly name: string
  readonly value: string
  readonly focused: boolean
  readonly editable: boolean
  readonly pressable: boolean
  readonly secure: boolean
  readonly bounds: Bounds | undefined
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })
const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
const STALE = /STALE_SNAPSHOT|SCREENSHOT_REQUIRED|WINDOW_CHANGED/
/** Windows owned by another process, such as system open and save dialogs, accept no pointer or key events. */
const UNREACHABLE = /-25201|resolve window ID/

const unquote = (value: string): string => { try { return JSON.parse(value) as string } catch { return value.slice(1, -1) } }

/** Parse the rows of an accessibility tree; rows without an id cannot be acted on and are skipped. */
export function parseTree(tree: string): Element[] {
  const elements: Element[] = []
  for (const line of tree.split('\n')) {
    const head = /^\s*- \[(\d+)\] (\w+)(.*)$/.exec(line)
    if (!head) continue
    const rest = head[3] as string
    const attribute = (key: string): string | undefined => {
      const match = new RegExp(`(?:^|\\s)${key}=("(?:[^"\\\\]|\\\\.)*")`).exec(rest)
      return match ? unquote(match[1] as string) : undefined
    }
    // A row reads `"title" = "value"`; an empty value is printed as `value=""` instead.
    const shown = /(?:^|\s)= ("(?:[^"\\]|\\.)*")/.exec(rest)
    const title = /(?:^|[^=\s]\s+|^\s+)("(?:[^"\\]|\\.)*")/.exec(shown ? rest.slice(0, shown.index) : rest)
    const box = /bounds=\[(-?[\d.]+),\s*(-?[\d.]+),\s*(-?[\d.]+),\s*(-?[\d.]+)\]/.exec(rest)
    const role = (head[2] as string).replace(/^AX/, '')
    const secure = /secure/i.test(role + rest.slice(0, 60))
    elements.push({
      id: head[1] as string, role, secure,
      name: title ? unquote(title[1] as string) : attribute('description') ?? attribute('help') ?? '',
      value: secure ? '' : shown ? unquote(shown[1] as string) : attribute('value') ?? '',
      focused: /(?:^|\s)focused(?:\s|$)/.test(rest),
      editable: /^(TextArea|TextField|SearchField|ComboBox)$/.test(role) || /valueWritable=true/.test(rest) && /Text/.test(role),
      pressable: /AXPress|"Press"/.test(rest) || role === 'Button',
      bounds: box ? [Number(box[1]), Number(box[2]), Number(box[3]), Number(box[4])] : undefined,
    })
  }
  return elements
}

const LISTED = /^(Button|TextArea|TextField|SearchField|ComboBox|CheckBox|RadioButton|PopUpButton|MenuButton|MenuItem|Link|Tab|Row|Cell|Slider|Switch)$/
const MODIFIERS: Readonly<Record<string, string>> = { cmd: 'command', command: 'command', meta: 'command', ctrl: 'control', control: 'control',
  alt: 'option', option: 'option', opt: 'option', shift: 'shift', win: 'win' }
const KEYS: Readonly<Record<string, string>> = { enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', tab: 'Tab', space: 'Space',
  backspace: 'Delete', delete: 'Delete', up: 'Up', down: 'Down', left: 'Left', right: 'Right', pageup: 'PageUp', pagedown: 'PageDown', home: 'Home', end: 'End' }

export class Ui {
  private win: Win | undefined
  private info: WindowInfo | undefined
  private shot: Shot | undefined
  private elements: Element[] = []
  private activeAt = Date.now()

  constructor(readonly app: App, private readonly inspect: (...values: unknown[]) => void) {}

  /** Bring the app back to the front: while the model was thinking, another app may have taken the focus. */
  private async front(): Promise<void> {
    if (Date.now() - this.activeAt > 1500) {
      await this.app.activate()
      await pause(250)
    }
    this.activeAt = Date.now()
  }

  /** Select the front window and capture it. */
  private async capture(): Promise<Win> {
    let windows = (await this.app.getWindows()).filter(item => item.isOnScreen && item.bounds.height > 100)
    if (windows.length === 0) {
      await this.app.show().catch(() => {})
      await pause(600)
      windows = (await this.app.getWindows()).filter(item => item.isOnScreen && item.bounds.height > 100)
    }
    const info = windows[0]
    if (!info) throw new Error('The app has no visible window. Try ui.key("cmd+n") or another way to open one.')
    this.info = info
    this.win = await this.app.getWindow(info.windowId)
    this.shot = await this.win.getScreenshot()
    return this.win
  }

  private async read(): Promise<Element[]> {
    const options = { maxElements: 1500, details: true }
    let tree = ''
    try { tree = await (this.win as Win).getAccessibilityTree(options) } catch {
      try { tree = await this.app.getAccessibilityTree(options) } catch { /* The screenshot alone must do. */ }
    }
    return this.elements = parseTree(tree)
  }

  /** Center of an element in screenshot pixels; undefined when it lies outside the window. */
  private center({ bounds }: Element): [number, number] | undefined {
    const { info, shot } = this
    if (!bounds || !info || !shot || bounds[2] < 3 || bounds[3] < 3) return undefined
    const x = Math.round((bounds[0] + bounds[2] / 2 - info.bounds.x) * shot.width / info.bounds.width)
    const y = Math.round((bounds[1] + bounds[3] / 2 - info.bounds.y) * shot.height / info.bounds.height)
    return x >= 0 && y >= 0 && x < shot.width && y < shot.height ? [x, y] : undefined
  }

  /** Show the front window: screenshot plus the controls that can be used, with their pixel positions. */
  async see(ms = 350): Promise<void> {
    await pause(ms)
    await this.capture()
    await this.read()
    const rows = this.elements.filter(item => LISTED.test(item.role) && (item.name !== '' || item.editable)).map((item) => {
      const at = this.center(item)
      if (!at) return undefined
      const value = item.editable && item.value !== '' ? ` = ${JSON.stringify(item.value.slice(0, 60))}` : ''
      return `${item.role} ${JSON.stringify(item.name.slice(0, 60))} @${at[0]},${at[1]}${value}${item.focused ? ' [focused]' : ''}`
    }).filter(row => row !== undefined)
    this.inspect(`Window ${JSON.stringify(this.info?.title)} ${this.shot?.width}x${this.shot?.height}\n${rows.slice(0, 70).join('\n')}${rows.length > 70 ? `\n… ${rows.length - 70} more` : ''}`, this.shot)
  }

  /** Click a pixel of the latest screenshot. */
  async click(x: number, y: number, options: { double?: boolean; right?: boolean } = {}): Promise<void> {
    await this.front()
    const win = this.win ?? await this.capture()
    const extra = { ...options.double ? { clickCount: 2 } : {}, ...options.right ? { mouseButton: 'right' } : {} }
    try { await win.click([x, y], extra) } catch (error) {
      if (STALE.test(message(error))) {
        const before = this.shot
        const next = await this.capture()
        // The same position means the same target only while the window keeps its size.
        if (before && (before.width !== this.shot?.width || before.height !== this.shot.height)) throw new Error('The window changed; call ui.see() and use new coordinates.')
        await next.click([x, y], extra)
      } else if (UNREACHABLE.test(message(error))) await this.press(x, y)
      else throw error
    }
    await pause(250)
  }

  /** Activate the smallest pressable element at a point through accessibility. */
  private async press(x: number, y: number): Promise<void> {
    const { info, shot } = this
    if (!info || !shot) throw new Error('Call ui.see() first.')
    const elements = parseTree(await this.app.getAccessibilityTree({ maxElements: 1500, details: true }))
    const px = info.bounds.x + x * info.bounds.width / shot.width
    const py = info.bounds.y + y * info.bounds.height / shot.height
    const hit = elements.filter(({ bounds: b, pressable }) => pressable && b && px >= b[0] && py >= b[1] && px < b[0] + b[2] && py < b[1] + b[3])
      .sort((a, b) => (a.bounds as Bounds)[2] * (a.bounds as Bounds)[3] - (b.bounds as Bounds)[2] * (b.bounds as Bounds)[3])[0]
    if (!hit) throw new Error('This system dialog accepts no clicks here; use ui.tap(name) with one of its buttons.')
    await this.app.invoke(hit.id)
  }

  /** Activate a control by its visible name; fails when the name is missing or ambiguous. */
  async tap(name: string): Promise<void> {
    if (!this.win) await this.capture()
    let elements = await this.read()
    let scope: Surface = this.win as Win
    const find = (): Element[] => {
      const usable = elements.filter(item => item.pressable || LISTED.test(item.role))
      const exact = usable.filter(item => item.name === name)
      return exact.length > 0 ? exact : usable.filter(item => item.name.includes(name))
    }
    let found = find()
    if (found.length === 0) {
      scope = this.app
      elements = parseTree(await this.app.getAccessibilityTree({ maxElements: 1500, details: true }))
      found = find()
    }
    const [target] = found
    if (!target) throw new Error(`No control named ${JSON.stringify(name)}; use ui.click(x, y) from the screenshot.`)
    if (found.length > 1) throw new Error(`${found.length} controls match ${JSON.stringify(name)}; use ui.click(x, y).`)
    if (target.pressable && (await scope.invoke(target.id)).dispatched) await pause(250)
    else {
      const at = this.center(target)
      if (!at) throw new Error(`${JSON.stringify(name)} is outside the window.`)
      await this.click(...at)
    }
  }

  /** Current name and value of the focused input, or of the only input. */
  async field(): Promise<Element | undefined> {
    if (!this.win) await this.capture()
    const inputs = (await this.read()).filter(item => item.editable)
    return inputs.find(item => item.focused) ?? (inputs.length === 1 ? inputs[0] : undefined)
  }

  /** Empty the current input and verify it, because a select-all shortcut can get lost. */
  async clear(): Promise<void> {
    await this.front()
    for (let attempt = 0; attempt < 3; attempt++) {
      const input = await this.field()
      if (!input) throw new Error('No input has focus. Click the input first.')
      if (input.value === '' && !input.secure) return
      if (attempt === 0 && !input.secure) await (this.win as Win).setValue(input.id, '').catch(() => {})
      else { await this.key('cmd+a'); await pause(250); await this.key('delete') }
      await pause(200)
      if (input.secure) return
    }
    if ((await this.field())?.value !== '') throw new Error('The input could not be emptied; call ui.see().')
  }

  /** Enter text at the focus. `at` clicks a pixel first; `enter` presses Return afterwards. */
  async type(text: string, options: { at?: [number, number]; enter?: boolean } = {}): Promise<void> {
    await this.front()
    if (options.at) await this.click(...options.at)
    // Digits and operators work in places that take no paste, such as Calculator. Letters could start an input method.
    if (/^[\d+\-*/=.,()% ]+$/.test(text)) {
      await this.app.typeText(text)
      await pause(200)
      if (options.enter) await this.key('enter')
      return
    }
    try { await this.app.paste(text) } catch (error) {
      // Paste is disabled when nothing editable has focus. Only an unambiguous input may be chosen for the caller.
      if (!/disabled|PASTE_NOT_CONSUMED/i.test(message(error))) throw error
      if (/PASTE_NOT_CONSUMED/.test(message(error))) throw new Error('The app may not have accepted the text; call ui.see() before trying again.')
      await pause(300)
      await this.capture()
      const inputs = (await this.read()).filter(item => item.editable && !item.secure && this.center(item))
      // A new document window has several inputs in its toolbar but a single text area.
      const areas = inputs.filter(item => item.role === 'TextArea')
      const input = inputs.find(item => item.focused) ?? (inputs.length === 1 ? inputs[0] : areas.length === 1 ? areas[0] : undefined)
      if (!input) throw new Error('No input has focus. Click the input first: ui.type(text, { at: [x, y] }).')
      await this.click(...this.center(input) as [number, number])
      await this.app.paste(text)
    }
    await pause(200)
    if (options.enter) await this.key('enter')
  }

  /** Press a key or combination such as "enter", "esc" or "cmd+shift+n". */
  async key(combination: string): Promise<void> {
    const parts = combination.split('+').map(part => part.trim()).filter(Boolean)
    const key = parts.pop() ?? ''
    const modifiers = parts.map((part) => {
      const modifier = MODIFIERS[part.toLowerCase()]
      if (!modifier) throw new Error(`Unknown modifier ${JSON.stringify(part)}`)
      return modifier
    })
    await this.front()
    try { await this.app.pressKey(KEYS[key.toLowerCase()] ?? key, modifiers) } catch (error) {
      if (!UNREACHABLE.test(message(error))) throw error
      throw new Error('A system dialog is open and accepts no keys; use ui.tap(name) with one of its buttons, for example ui.tap("取消").')
    }
    await pause(200)
  }

  /** Scroll at a pixel; positive lines move down. */
  async scroll(x: number, y: number, lines: number): Promise<void> {
    const win = await this.capture()
    for (let left = Math.trunc(lines); left !== 0;) {
      const step = Math.max(-10, Math.min(10, left))
      await win.scroll({ x, y, deltaLinesX: 0, deltaLinesY: -step })
      left -= step
    }
    await pause(200)
  }

  async drag(from: [number, number], to: [number, number]): Promise<void> {
    await (this.win ?? await this.capture()).drag(from, to)
    await pause(250)
  }

  async wait(ms: number): Promise<void> { await pause(Math.min(ms, 10_000)) }
}

/** Open or switch to an app and return its controls. */
export async function use(cua: Cua, inspect: (...values: unknown[]) => void, name: string): Promise<Ui> {
  let app: App
  try { app = await cua.getApp(name) } catch (error) {
    if (!/not.?found|unavailable|no .*match|ambiguous|multiple/i.test(message(error))) throw error
    // Localised names do not always resolve directly.
    const matches = await cua.findApps(name)
    const exact = matches.filter(item => item.displayName === name)
    const match = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : undefined
    if (!match) throw new Error(`${message(error)}. Similar apps: ${matches.slice(0, 8).map(item => item.displayName).join(', ') || 'none'}`)
    app = await cua.getApp(match.id)
  }
  await app.activate()
  await pause(300)
  return new Ui(app, inspect)
}
