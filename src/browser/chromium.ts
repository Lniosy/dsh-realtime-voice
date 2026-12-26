/** Chrome, Edge or Chromium through Playwright: a dedicated profile, or an existing browser over CDP. */
import { access, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Browser, BrowserContext, Locator, Page } from 'playwright-core'
import type { BrowserAction, ElementFacts } from '../agent/actions.ts'
import type { Config } from '../config.ts'
import type { Capability } from '../protocol.ts'
import { VoiceError, abortable, errorText, sleep } from '../util.ts'
import { FACTS_SOURCE, SECRETS_SOURCE, maskSecrets, toFacts } from './facts.ts'
import type { BrowserBackend } from './types.ts'

const ACTION_TIMEOUT_MS = 8000
const NAVIGATION_TIMEOUT_MS = 30_000

type Channel = 'chrome' | 'msedge' | 'chromium'

const INSTALL_PATHS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  darwin: {
    chrome: ['/Applications/Google Chrome.app', join(homedir(), 'Applications/Google Chrome.app')],
    msedge: ['/Applications/Microsoft Edge.app', join(homedir(), 'Applications/Microsoft Edge.app')],
  },
  win32: {
    chrome: ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'].map(key => join(process.env[key] ?? 'C:\\', 'Google/Chrome/Application/chrome.exe')),
    msedge: ['PROGRAMFILES(X86)', 'PROGRAMFILES'].map(key => join(process.env[key] ?? 'C:\\', 'Microsoft/Edge/Application/msedge.exe')),
  },
  linux: {
    chrome: ['/opt/google/chrome/chrome'],
    msedge: ['/opt/microsoft/msedge/msedge'],
  },
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}

export class ChromiumBackend implements BrowserBackend {
  readonly id = 'chromium'
  private browser: Browser | undefined
  private context: BrowserContext | undefined
  private opening: Promise<BrowserContext> | undefined
  private page: Page | undefined
  private disposed = false

  constructor(private readonly config: Config['chromium'], private readonly dataDir: string) {}

  private async channel(): Promise<Channel | undefined> {
    if (this.config.channel !== '') return this.config.channel as Channel
    const installed = INSTALL_PATHS[process.platform] ?? {}
    for (const channel of ['chrome', 'msedge'] as const) {
      for (const path of installed[channel] ?? []) if (await exists(path)) return channel
    }
    const { chromium } = await import('playwright-core')
    return await exists(chromium.executablePath()) ? 'chromium' : undefined
  }

  async probe(): Promise<Capability> {
    if (this.config.mode === 'attach') return { available: true, detail: `CDP ${new URL(this.config.endpoint).host}` }
    if (this.config.executablePath !== '') {
      return await exists(this.config.executablePath) ? { available: true, detail: this.config.executablePath }
        : { available: false, detail: 'chromium.executablePath 不存在 / does not exist' }
    }
    const channel = await this.channel()
    return channel ? { available: true, detail: channel }
      : { available: false, detail: '未找到 Chrome 或 Edge / Chrome or Edge is not installed' }
  }

  begin(): void {}

  /** The page the user sees last: a new tab takes over, and closing it returns to the previous one. */
  private current(): Page | undefined {
    if (this.page && !this.page.isClosed()) return this.page
    return this.page = this.context?.pages().at(-1)
  }

  private open(): Promise<BrowserContext> {
    if (this.context) return Promise.resolve(this.context)
    return this.opening ??= this.launch().finally(() => { this.opening = undefined })
  }

  private async launch(): Promise<BrowserContext> {
    const { chromium } = await import('playwright-core')
    let context: BrowserContext
    try {
      if (this.config.mode === 'attach') {
        this.browser = await chromium.connectOverCDP(this.config.endpoint, { timeout: 10_000 })
        context = this.browser.contexts()[0] ?? await this.browser.newContext()
      } else {
        const profile = this.config.userDataDir || join(this.dataDir, 'chromium')
        await mkdir(profile, { recursive: true, mode: 0o700 })
        const channel = this.config.executablePath === '' ? await this.channel() : undefined
        if (this.config.executablePath === '' && channel === undefined) {
          throw new Error('未找到 Chrome 或 Edge，请安装或设置 chromium.executablePath / Chrome or Edge is not installed')
        }
        context = await chromium.launchPersistentContext(profile, {
          headless: this.config.headless, viewport: this.config.headless ? { width: 1280, height: 800 } : null,
          ...channel === undefined ? { executablePath: this.config.executablePath } : { channel },
        })
      }
    } catch (error) {
      throw new VoiceError('BROWSER_UNAVAILABLE', `无法连接浏览器 / cannot open the browser: ${errorText(error).split('\n')[0]}`, true)
    }
    const release = (): void => { if (this.context === context) { this.context = undefined; this.page = undefined; this.browser = undefined } }
    context.on('close', release)
    this.browser?.on('disconnected', release)
    context.on('page', (page) => { this.page = page })
    if (this.disposed) { await this.closeContext(context); throw new VoiceError('DISPOSED', 'The plugin was unloaded', true) }
    this.page = context.pages().at(-1)
    return this.context = context
  }

  async snapshot(signal: AbortSignal): Promise<string | undefined> {
    const page = this.current()
    if (!page || page.url() === 'about:blank') return undefined
    // Read before and after, because the user may be typing while the snapshot is taken.
    const before = await this.secrets(page, signal)
    const raw = await page.ariaSnapshot({ mode: 'ai', signal, timeout: ACTION_TIMEOUT_MS })
    const after = await this.secrets(page, signal)
    const tree = maskSecrets(raw, before && after ? [...before, ...after] : undefined)
    const title = await abortable(page.title(), signal).catch(() => { signal.throwIfAborted(); return '' })
    return `URL: ${page.url()}\nTitle: ${title}\n${tree}`
  }

  /** Values of password, card and one-time-code fields in every frame; undefined when a frame could not be read. */
  private async secrets(page: Page, signal: AbortSignal): Promise<string[] | undefined> {
    try {
      const frames = await abortable(Promise.all(page.frames().map(frame => frame.evaluate(SECRETS_SOURCE) as Promise<unknown>)), signal)
      return frames.flat().filter(value => typeof value === 'string')
    } catch { signal.throwIfAborted(); return undefined }
  }

  private locate(ref: string): Locator {
    const page = this.current()
    if (!page) throw new VoiceError('NO_PAGE', 'No page is open; use navigate first')
    return page.locator(`aria-ref=${/^\d/.test(ref) ? `e${ref}` : ref}`)
  }

  async inspect(action: BrowserAction, signal: AbortSignal): Promise<ElementFacts | undefined> {
    if (action.type === 'click' || action.type === 'type') {
      const read = new Function('el', `return (${FACTS_SOURCE})(el)`) as (el: Element) => unknown
      return toFacts(await abortable(this.locate(action.ref).evaluate(read, undefined, { timeout: ACTION_TIMEOUT_MS }), signal))
    }
    if (action.type !== 'press') return undefined
    const page = this.current()
    if (!page) throw new VoiceError('NO_PAGE', 'No page is open; use navigate first')
    // Focus inside a frame or shadow root resolves to the frame or host element, which counts as unknown.
    return toFacts(await abortable(page.evaluate(`(function () {
      var el = document.activeElement;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      return (${FACTS_SOURCE})(el);
    })()`), signal))
  }

  async perform(action: BrowserAction, signal: AbortSignal): Promise<void> {
    const options = { signal, timeout: ACTION_TIMEOUT_MS }
    if (action.type === 'navigate') {
      const context = await abortable(this.open(), signal)
      const page = this.current() ?? await abortable(context.newPage(), signal)
      this.page = page
      await page.goto(action.url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS, signal })
      await page.bringToFront().catch(() => {})
      return
    }
    const page = this.current()
    if (!page) throw new VoiceError('NO_PAGE', 'No page is open; use navigate first')
    switch (action.type) {
      case 'click': await this.locate(action.ref).click(options); break
      case 'type': {
        const target = this.locate(action.ref)
        await target.fill(action.text, options)
        if (action.submit) await target.press('Enter', options)
        break
      }
      case 'select': await this.locate(action.ref).selectOption(action.value, options); break
      case 'press': await abortable(page.keyboard.press(action.key), signal); break
      case 'scroll': {
        const delta = (action.direction === 'down' ? 0.85 : -0.85) * action.pages
        await abortable(page.evaluate(`window.scrollBy({ top: window.innerHeight * ${delta}, behavior: 'instant' })`), signal)
        break
      }
      case 'back': await page.goBack({ waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS, signal }); return
    }
    // Give a click time to start a navigation or open a tab, then let that document load.
    await sleep(120, signal)
    await this.current()?.waitForLoadState('domcontentloaded', { timeout: 5000, signal }).catch(() => { signal.throwIfAborted() })
  }

  private async closeContext(context: BrowserContext): Promise<void> {
    // In attach mode the browser belongs to the user: disconnect and leave its tabs open.
    if (this.config.mode === 'attach') await this.browser?.close()
    else await context.close()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.opening?.catch(() => {})
    const { context } = this
    if (context) await this.closeContext(context).catch(() => {})
  }
}
