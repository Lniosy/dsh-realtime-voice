/**
 * ego lite through its own `ego-browser nodejs` CLI, inside a dedicated task space.
 *
 * Each operation is one short script on stdin. No debugging port and no browser extension is involved. Values reach
 * the script as JSON literals, and no shell is used.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { UNKNOWN_ELEMENT, type BrowserAction, type ElementFacts } from '../agent/actions.ts'
import type { Config } from '../config.ts'
import type { Capability } from '../protocol.ts'
import { VoiceError, clip, redact } from '../util.ts'
import { FACTS_SOURCE, SECRETS_SOURCE, maskQuoted, toFacts } from './facts.ts'
import type { BrowserBackend } from './types.ts'

const MARKER = '@@dsh-voice@@'
const MAX_OUTPUT = 4_000_000

const literal = (value: unknown): string => JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

export async function findEgo(configured: string): Promise<string | undefined> {
  if (configured !== '') return await executable(configured) ? configured : undefined
  if (process.platform !== 'darwin' && process.platform !== 'win32') return undefined
  // Desktop apps on macOS start with a minimal PATH, so the installer's directory is checked as well.
  const directories = [...(process.env.PATH ?? '').split(delimiter), join(homedir(), '.local', 'bin')].filter(Boolean)
  const file = process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser'
  for (const directory of directories) if (await executable(join(directory, file))) return join(directory, file)
  return undefined
}

async function executable(path: string): Promise<boolean> {
  try { await access(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK); return true } catch { return false }
}

export class EgoBackend implements BrowserBackend {
  readonly id = 'ego'
  private space = EgoBackend.newSpace()
  private opened = false
  private lost = false
  /** Page label opened by the last click; ego reports it in the click receipt. */
  private label: string | undefined

  constructor(private readonly config: Config['ego']) {}

  private static newSpace(): string { return `dsh voice ${randomBytes(3).toString('hex')}` }

  async probe(): Promise<Capability> {
    const command = await findEgo(this.config.command)
    if (command) return { available: true, detail: command }
    return { available: false, detail: process.platform === 'darwin' || process.platform === 'win32'
      ? '未检测到 ego lite，请安装后重试 / ego lite is not installed (https://github.com/citrolabs/ego-lite)'
      : 'ego lite 仅支持 macOS 与 Windows / ego lite supports macOS and Windows only' }
  }

  /** After the user took over or closed the space, a new instruction starts in a fresh one. */
  begin(): void {
    if (!this.lost) return
    this.lost = false
    this.opened = false
    this.label = undefined
    this.space = EgoBackend.newSpace()
  }

  /** Run `body` with `task` and `page` in scope; its return value comes back as JSON. */
  private async run(body: string, signal: AbortSignal, create = false): Promise<unknown> {
    signal.throwIfAborted()
    const command = await findEgo(this.config.command)
    if (!command) throw new VoiceError('EGO_MISSING', (await this.probe()).detail, true)
    const script = `
const reply = (value) => console.log(${literal(MARKER)} + JSON.stringify(value));
try {
  const name = ${literal(this.space)};
  const entry = (await listTaskSpaces()).find((space) => space.name === name);
  if (entry && (entry.ownership === 'user' || entry.ownership === 'agentDelegatedToUser')) reply({ lost: 'user' });
  else if (!entry && !${create}) reply({ lost: 'closed' });
  else {
    const task = entry ? await useTaskSpace(name) : await createTaskSpace(name);
    const tabs = await task.tabs();
    const tab = tabs.find((item) => item.label && item.label === ${literal(this.label ?? null)}) ?? tabs.find((item) => item.active && item.label) ?? tabs.filter((item) => item.label).at(-1);
    const page = tab ? task.page(tab.label) : await task.newPage();
    const value = await (async () => { ${body} })();
    reply({ value: value === undefined ? null : value });
  }
} catch (error) { reply({ error: String(error && error.message || error) }); }
`
    const output = await this.exec(command, script, signal)
    const line = output.split('\n').findLast(row => row.startsWith(MARKER))
    if (line === undefined) throw new VoiceError('EGO_FAILED', `ego-browser 没有返回结果 / no result: ${redact(clip(output.trim(), 300))}`, true)
    const answer = JSON.parse(line.slice(MARKER.length)) as { value?: unknown; error?: string; lost?: 'user' | 'closed' }
    if (answer.lost !== undefined) {
      this.lost = true
      throw new VoiceError('EGO_TAKEN_OVER', answer.lost === 'user' ? '你已接管 ego 页面，操作已停止 / you took control of the ego space'
        : 'ego 任务空间已关闭，操作已停止 / the ego space was closed', true)
    }
    if (answer.error !== undefined) throw new VoiceError('EGO_ACTION', redact(clip(answer.error, 400)))
    this.opened = true
    return answer.value
  }

  private exec(command: string, script: string, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: homedir() })
      let output = ''
      let errors = ''
      let failure: Error | undefined
      const stop = (reason: Error): void => {
        failure ??= reason
        child.kill('SIGTERM')
        setTimeout(() => { child.kill('SIGKILL') }, 1000).unref()
      }
      const onAbort = (): void => { stop(signal.reason as Error) }
      const timer = setTimeout(() => { stop(new VoiceError('EGO_TIMEOUT', 'ego-browser 响应超时 / timed out')) }, this.config.timeoutMs)
      signal.addEventListener('abort', onAbort, { once: true })
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        output += chunk
        if (output.length > MAX_OUTPUT) stop(new VoiceError('EGO_OUTPUT', 'ego-browser 输出过大 / output is too large'))
      })
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors = (errors + chunk).slice(-2000) })
      child.stdin.on('error', () => { /* The exit handler reports a process that stopped reading. */ })
      const finish = (): void => { clearTimeout(timer); signal.removeEventListener('abort', onAbort) }
      child.on('error', (error) => { finish(); reject(new VoiceError('EGO_FAILED', `无法启动 ego-browser / cannot start: ${error.message}`, true)) })
      // Settle on exit rather than on kill, so the next instruction never overlaps this script.
      child.on('close', () => { finish(); if (failure) reject(failure); else resolve(output === '' ? errors : output) })
      child.stdin.end(script)
    })
  }

  async snapshot(signal: AbortSignal): Promise<string | undefined> {
    if (!this.opened) return undefined
const result = await this.run(`const read = () => page.evaluate(${literal(SECRETS_SOURCE)});
      const before = await read(); const text = 'URL: ' + await page.url() + '\\n' + await page.snapshot();
      return { text, secrets: [...before, ...await read()] };`, signal) as { text: string; secrets: string[] }
    return maskQuoted(result.text, result.secrets)
  }

  async inspect(action: BrowserAction, signal: AbortSignal): Promise<ElementFacts | undefined> {
    if (action.type !== 'click' && action.type !== 'type' && action.type !== 'press') return undefined
    const focused = `(function () { var el = document.activeElement;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      return (${FACTS_SOURCE})(el); })()`
    // Refs exist only in ego's API. Hovering is what a click does first, and it makes the target visible to page code.
    const hovered = `(function () { var root = document, last = null;
      for (;;) { var all = root.querySelectorAll(':hover'); if (!all.length) break; last = all[all.length - 1];
        if (!last.shadowRoot) break; root = last.shadowRoot; }
      return (${FACTS_SOURCE})(last); })()`
    const body = action.type === 'press' ? `return await page.evaluate(${literal(focused)});`
      : action.type === 'type' ? `await page.focus(${literal(`@${action.ref}`)}); return await page.evaluate(${literal(focused)});`
        : `await page.hover(${literal(`@${action.ref}`)}); return await page.evaluate(${literal(hovered)});`
    try { return toFacts(await this.run(body, signal)) } catch (error) {
      // An element that cannot be inspected is treated as risky, not as safe.
      if (error instanceof VoiceError && error.code === 'EGO_ACTION') return UNKNOWN_ELEMENT
      throw error
    }
  }

  async perform(action: BrowserAction, signal: AbortSignal): Promise<void> {
    const ref = 'ref' in action ? literal(`@${action.ref}`) : ''
    const settle = `await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});`
    const body = ((): string => {
      switch (action.type) {
        case 'navigate': return `await page.goto(${literal(action.url)});`
        case 'click': return `const receipt = await page.click(${ref}, { label: 'voice instruction click' }); ${settle}
          return receipt?.popups?.at(-1)?.label ?? null;`
        case 'type': return `await page.fill(${ref}, ${literal(action.text)});${action.submit ? ` await page.press(${ref}, 'Enter'); ${settle}` : ''}`
        case 'select': return `await page.selectOption(${ref}, ${literal(action.value)});`
        case 'press': return `await page.keyboard.press(${literal(action.key)}); ${settle}`
        case 'scroll': return `await page.evaluate(${literal(
          `window.scrollBy({ top: window.innerHeight * ${(action.direction === 'down' ? 0.85 : -0.85) * action.pages}, behavior: 'instant' })`)});`
        case 'back': return `await page.evaluate('history.back()'); ${settle}`
      }
    })()
    const popup = await this.run(body, signal, action.type === 'navigate' && !this.opened)
    if (action.type === 'click' && typeof popup === 'string') this.label = popup
  }

  async dispose(): Promise<void> {
    if (!this.opened || this.lost) return
    // Closes only pages this plugin opened; pages the user opened in the space stay.
    await this.run('await task.finish({ keep: [] });', AbortSignal.timeout(5000)).catch(() => {})
  }
}
