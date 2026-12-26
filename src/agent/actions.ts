/** Action vocabulary offered to the fast model, argument validation, and risk classification. */
import { VoiceError, clip } from '../util.ts'

export type Action =
  | { type: 'navigate'; url: string }
  | { type: 'click'; ref: string }
  | { type: 'type'; ref: string; text: string; submit: boolean }
  | { type: 'select'; ref: string; value: string }
  | { type: 'press'; key: string }
  | { type: 'scroll'; direction: 'up' | 'down'; pages: number }
  | { type: 'back' }
  | { type: 'wait'; ms: number }
  | { type: 'desktop'; task: string }
  | { type: 'done'; message: string }

export type BrowserAction = Exclude<Action, { type: 'desktop' | 'done' | 'wait' }>

export interface ActionSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

const object = (properties: Record<string, unknown>, required: string[]): Record<string, unknown> =>
  ({ type: 'object', properties, required, additionalProperties: false })
const ref = { type: 'string', description: 'Element ref copied from the latest snapshot, for example e12 or 12.' }

const BROWSER_SCHEMAS: readonly ActionSchema[] = [
  { name: 'navigate', description: 'Open an http(s) URL in the current tab.', parameters: object({ url: { type: 'string' } }, ['url']) },
  { name: 'click', description: 'Click an element.', parameters: object({ ref }, ['ref']) },
  { name: 'type', description: 'Replace the text of an input. submit=true presses Enter afterwards.',
    parameters: object({ ref, text: { type: 'string' }, submit: { type: 'boolean' } }, ['ref', 'text']) },
  { name: 'select', description: 'Choose an option of a <select> by value or visible label.',
    parameters: object({ ref, value: { type: 'string' } }, ['ref', 'value']) },
  { name: 'press', description: 'Press a key or combination on the focused element, for example Escape or ControlOrMeta+a.',
    parameters: object({ key: { type: 'string' } }, ['key']) },
  { name: 'scroll', description: 'Scroll the page by a number of screens.',
    parameters: object({ direction: { type: 'string', enum: ['up', 'down'] }, pages: { type: 'number' } }, ['direction']) },
  { name: 'back', description: 'Go back one page.', parameters: object({}, []) },
]
const WAIT: ActionSchema = { name: 'wait', description: 'Wait for the page or app to change, at most 5000 ms.',
  parameters: object({ ms: { type: 'number' } }, ['ms']) }
const DONE: ActionSchema = { name: 'done',
  description: 'End the instruction: it is complete, impossible, or needs information from the user. Say which in one short sentence.',
  parameters: object({ message: { type: 'string' } }, ['message']) }
const DESKTOP: ActionSchema = { name: 'desktop_task',
  description: 'Hand a task in desktop applications (anything outside the browser page) to the desktop agent and get its report. '
    + 'Give one complete instruction, including every detail the user said.',
  parameters: object({ task: { type: 'string' } }, ['task']) }

export function actionSchemas(offer: { browser: boolean; desktop: boolean }): ActionSchema[] {
  return [...offer.browser ? BROWSER_SCHEMAS : [], ...offer.desktop ? [DESKTOP] : [], WAIT, DONE]
}

const invalid = (message: string): VoiceError => new VoiceError('INVALID_ACTION', message)

function text(args: Record<string, unknown>, key: string, limit: number, allowEmpty = false): string {
  const value = args[key]
  if (typeof value !== 'string') throw invalid(`"${key}" must be a string`)
  if (!allowEmpty && value.trim() === '') throw invalid(`"${key}" must not be empty`)
  if (value.length > limit) throw invalid(`"${key}" is longer than ${limit} characters`)
  return value
}

function refOf(args: Record<string, unknown>): string {
  const value = typeof args.ref === 'number' ? String(args.ref) : text(args, 'ref', 40)
  const match = /^(?:@|ref=|aria-ref=)?((?:f\d+)?e?\d+)$/.exec(value.trim())
  if (!match?.[1]) throw invalid(`"${value}" is not an element ref`)
  return match[1]
}

/** Only web pages may be opened: file:, javascript:, data: and browser-internal URLs are refused. */
export function safeUrl(input: string): string {
  const trimmed = input.trim()
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[^/:]+:\d+(\/|$)/.test(trimmed) ? trimmed : `https://${trimmed}`
  let url: URL
  try { url = new URL(candidate) } catch { throw invalid(`"${clip(input, 80)}" is not a URL`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid(`URLs with ${url.protocol} are not allowed`)
  if (url.username !== '' || url.password !== '') throw invalid('URLs must not contain credentials')
  return url.href
}

const KEY = /^(?:(?:Control|Shift|Alt|Meta|ControlOrMeta)\+)*(?:[A-Za-z][A-Za-z0-9]{0,19}|[\x21-\x7e])$/

/** Validate one model tool call. Throws `INVALID_ACTION` with a message the model can act on. */
export function parseAction(name: string, rawArguments: string): Action {
  let parsed: unknown
  try { parsed = rawArguments.trim() === '' ? {} : JSON.parse(rawArguments) } catch { throw invalid('Arguments are not valid JSON') }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw invalid('Arguments must be an object')
  const args = parsed as Record<string, unknown>
  switch (name) {
    case 'navigate': return { type: 'navigate', url: safeUrl(text(args, 'url', 4000)) }
    case 'click': return { type: 'click', ref: refOf(args) }
    case 'type': {
      if (args.submit !== undefined && typeof args.submit !== 'boolean') throw invalid('"submit" must be a boolean')
      return { type: 'type', ref: refOf(args), text: text(args, 'text', 20_000, true), submit: args.submit === true }
    }
    case 'select': return { type: 'select', ref: refOf(args), value: text(args, 'value', 500, true) }
    case 'press': {
      const key = text(args, 'key', 60).trim()
      if (!KEY.test(key)) throw invalid(`"${key}" is not a key name`)
      return { type: 'press', key }
    }
    case 'scroll': {
      if (args.direction !== 'up' && args.direction !== 'down') throw invalid('"direction" must be up or down')
      const pages = args.pages === undefined ? 1 : Number(args.pages)
      if (!Number.isFinite(pages) || pages <= 0) throw invalid('"pages" must be a positive number')
      return { type: 'scroll', direction: args.direction, pages: Math.min(pages, 10) }
    }
    case 'back': return { type: 'back' }
    case 'wait': {
      const ms = Number(args.ms)
      if (!Number.isFinite(ms) || ms < 0) throw invalid('"ms" must be a non-negative number')
      return { type: 'wait', ms: Math.min(ms, 5000) }
    }
    case 'desktop_task': return { type: 'desktop', task: text(args, 'task', 4000) }
    case 'done': return { type: 'done', message: clip(text(args, 'message', 4000), 600) }
    default: throw invalid(`Unknown action "${clip(name, 40)}"`)
  }
}

/** Live facts about the element an action would affect, read from the page and not from the model. */
export interface ElementFacts {
  /** False when the element could not be inspected, for example inside a cross-origin frame. */
  known: boolean
  tag: string
  type: string
  role: string
  name: string
  /** Element submits its form when activated. */
  submits: boolean
  /** Enter in this field, or this button, runs a search. */
  search: boolean
  editable: boolean
  multiline: boolean
  /** Password, payment-card or one-time-code field. */
  sensitive: boolean
  url: string
}

export const UNKNOWN_ELEMENT: ElementFacts = { known: false, tag: '', type: '', role: '', name: '', submits: false, search: false,
  editable: false, multiline: false, sensitive: false, url: '' }

/** Identity compared before and after a confirmation, so approval cannot be spent on a different element. */
export function fingerprint(facts: ElementFacts): string {
  return JSON.stringify([facts.known, facts.tag, facts.type, facts.role, facts.name, facts.submits, facts.url])
}

const RISKY_ZH = /发送|发出|发消息|发给|发到|转发|群发|发布|发表|提交|删除|删掉|移除|清空|清除|注销|付款|支付|购买|下单|结算|结账|转账|汇款|充值|提现|订购|订阅|授权|同意并|确认|卸载|抹掉|退款|回复/
const RISKY_EN = /\b(send|submit|delete|remove|erase|discard|clear all|empty trash|pay|payment|purchase|buy|place order|order now|checkout|check out|transfer|withdraw|publish|unsubscribe|subscribe|authori[sz]e|confirm|uninstall|deactivate|close account|refund|merge|deploy)\b/i
const RISKY_EXACT = /^(post|tweet|reply|share|comment|book|donate)$/i

export function riskyWords(value: string): boolean {
  return RISKY_ZH.test(value) || RISKY_EN.test(value) || RISKY_EXACT.test(value.trim())
}

function activationRisk(facts: ElementFacts): string | undefined {
  if (!facts.known) return '无法核实目标元素 / target element could not be inspected'
  if (riskyWords(facts.name)) return `可能产生不可撤销的影响 / may be irreversible: "${clip(facts.name, 60)}"`
  if (facts.submits && !facts.search) return '将提交表单 / submits a form'
  return undefined
}

/**
 * Explain why a browser action needs confirmation, or return undefined when it may run directly.
 * The decision uses page facts so that neither the model nor page text can talk its way past it.
 */
export function browserRisk(action: BrowserAction, facts: ElementFacts | undefined): string | undefined {
  const element = facts ?? UNKNOWN_ELEMENT
  switch (action.type) {
    case 'click': return activationRisk(element)
    case 'type': {
      if (!element.known) return activationRisk(element)
      if (element.sensitive) return '将填写敏感字段 / fills a sensitive field'
      return action.submit ? enterRisk(element) : undefined
    }
    case 'press': {
      const key = action.key.split('+').at(-1) ?? ''
      if (/^(Enter|NumpadEnter|Return)$/i.test(key)) return enterRisk(element)
      if (key === 'Space' || key === ' ') return element.known && element.editable ? undefined : activationRisk(element)
      if (/^(Delete|Backspace)$/.test(key) && !(element.known && element.editable)) return '可能删除选中内容 / may delete the selection'
      // Single letters outside an input are shortcuts on many sites (for example "archive" or "send").
      if (/^[A-Za-z#]$/.test(key) && !(element.known && element.editable) && !/^(ControlOrMeta|Control|Meta)\+[acf]$/i.test(action.key)) {
        return '可能触发网页快捷键 / may trigger a page shortcut'
      }
      return undefined
    }
    case 'navigate': case 'select': case 'scroll': case 'back': return undefined
  }
}

function enterRisk(facts: ElementFacts): string | undefined {
  if (!facts.known) return activationRisk(facts)
  if (facts.search) return undefined
  if (facts.editable) return '回车可能发送或提交内容 / Enter may send or submit'
  return activationRisk(facts)
}

/** One line for the action stream. Typed text is shown only for ordinary fields. */
export function describeAction(action: Action, facts?: ElementFacts): string {
  const target = facts?.known && facts.name !== '' ? `“${clip(facts.name, 40)}”` : 'ref' in action ? `#${action.ref}` : ''
  switch (action.type) {
    case 'navigate': return `打开 ${clip(action.url, 120)}`
    case 'click': return `点击 ${target}`
    case 'type': return `在 ${target} 输入${facts?.known && !facts.sensitive ? ` “${clip(action.text, 60)}”` : '内容'}${action.submit ? ' 并回车' : ''}`
    case 'select': return `在 ${target} 选择 “${clip(action.value, 40)}”`
    case 'press': return `按键 ${action.key}`
    case 'scroll': return `向${action.direction === 'up' ? '上' : '下'}滚动`
    case 'back': return '后退'
    case 'wait': return `等待 ${action.ms} ms`
    case 'desktop': return `桌面任务：${clip(action.task, 120)}`
    case 'done': return action.message
  }
}
