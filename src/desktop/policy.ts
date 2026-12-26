/**
 * Risk rules for desktop control, applied to each operation a program really performs.
 *
 * Operations arrive as `{ method, params }` from the DSH tool pipeline, so program text cannot disguise them.
 */
import { riskyWords } from '../agent/actions.ts'
import { clip } from '../util.ts'

export interface DesktopOperation { readonly method: string; readonly params: Readonly<Record<string, unknown>> }

export type DesktopPolicy = 'risky' | 'mutating' | 'never'

export interface Verdict {
  readonly summary: string
  readonly reason: string
  /** One approval covers further operations of this kind within the same instruction. */
  readonly once: boolean
}

const OBSERVE = new Set(['getCapabilities', 'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'listActions', 'getActionSchema', 'screenshot'])
/** Changes what is visible, not what an application stores or sends. */
const VIEW = new Set(['launchApp', 'activate', 'show', 'scroll', 'mouseMove'])
const POINT = new Set(['invoke', 'click', 'performAction', 'toggleMouse', 'drag'])
const TEXT = new Set(['typeText', 'paste', 'setValue', 'selectText'])

/** Remembers recent accessibility trees, to name the element an operation refers to only by id. */
export class ElementLabels {
  private readonly trees = new Map<string, string[]>()

  record(params: Readonly<Record<string, unknown>>, tree: string): void {
    const key = String(params.appHandle)
    // A diff lists only changed rows, so a few earlier reads stay available behind it.
    this.trees.set(key, [tree, ...this.trees.get(key) ?? []].slice(0, 6))
  }

  find(params: Readonly<Record<string, unknown>>): string | undefined {
    if (typeof params.elementId !== 'string') return undefined
    const id = params.elementId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const row = new RegExp(`^\\s*(?:-\\s*)?(?:\\[${id}\\]|[~+>]${id}(?=[\\s^>]))(.*)$`, 'm')
    for (const tree of this.trees.get(String(params.appHandle)) ?? []) {
      const match = row.exec(tree)
      if (match) return (match[1] as string).trim()
    }
    return undefined
  }
}

/** A row that carries only a role, such as `AXButton`, says nothing about what the element does. */
const named = (row: string | undefined): row is string => row !== undefined && /["“「:=]|[\u4e00-\u9fff]/.test(row)

/** One line for the action stream; undefined for operations that only observe. */
export function describeOperation({ method, params }: DesktopOperation, labels: ElementLabels): string | undefined {
  if (OBSERVE.has(method) || method === 'mouseMove') return undefined
  const row = labels.find(params)
  const target = named(row) ? ` “${clip(row, 60)}”` : typeof params.x === 'number' ? ` (${params.x}, ${String(params.y)})` : ''
  if (TEXT.has(method)) {
    const text = params.text ?? params.value
    return `桌面：输入${/secure/i.test(row ?? '') || typeof text !== 'string' ? '内容' : ` “${clip(text, 60)}”`}`
  }
  if (method === 'pressKey' || method === 'sendKeyEvent') {
    return `桌面：按键 ${[...Array.isArray(params.modifiers) ? params.modifiers.map(String) : [], String(params.key)].join('+')}`
  }
  const names: Record<string, string> = { launchApp: '启动应用', activate: '切换到应用', show: '显示窗口', scroll: '滚动', drag: '拖动' }
  return `桌面：${names[method] ?? '点击'}${target}`
}

export function judgeOperation(operation: DesktopOperation, policy: DesktopPolicy, labels: ElementLabels, context: string): Verdict | undefined {
  const { method, params } = operation
  if (policy === 'never' || OBSERVE.has(method)) return undefined
  const row = labels.find(params)
  const target = named(row) ? `“${clip(row, 80)}”` : ''
  const ask = (summary: string, reason: string, once = false): Verdict => ({ summary: `桌面：${summary}`, reason, once })

  if (POINT.has(method)) {
    const what = `${method === 'drag' ? '拖动' : '点击'} ${target || '一个没有名称的位置'}`
    if (row !== undefined && riskyWords(row)) return ask(what, '可能产生不可撤销的影响 / may be irreversible')
    if (typeof params.action === 'string' && riskyWords(params.action)) return ask(`${what}（${clip(params.action, 40)}）`, '可能产生不可撤销的影响 / may be irreversible')
    if (target === '') {
      return riskyWords(context) ? ask(what, '指令涉及敏感操作，且无法识别点击目标 / sensitive task, unknown target')
        : ask(what, '无法识别点击目标；同意后，本条指令内不再询问此类点击 / unknown target; asked once per instruction', true)
    }
  } else if (method === 'pressKey' || method === 'sendKeyEvent') {
    const key = String(params.key)
    const modifiers = Array.isArray(params.modifiers) ? params.modifiers.map(String) : []
    const combination = [...modifiers, key].join('+')
    if (/^(return|enter|numpadenter|keypadenter|kp_enter)$/i.test(key)) return ask(`按下 ${combination}`, '回车可能发送或提交内容 / Enter may send or submit')
    if (/^(delete|backspace|forwarddelete|del)$/i.test(key) && modifiers.length > 0) return ask(`按下 ${combination}`, '可能删除选中内容 / may delete the selection')
  } else if (TEXT.has(method)) {
    if (/secure/i.test(row ?? '')) return ask(`填写 ${target}`, '将填写密码字段 / fills a password field')
    if (method === 'typeText' && /[\r\n]/.test(String(params.text))) return ask('输入带换行的文字', '换行会按下回车，可能发送内容 / a line break presses Enter')
  } else if (!VIEW.has(method)) {
    return ask(`未知操作 ${clip(method, 40)}`, '未知的桌面操作 / unknown operation')
  }
  return policy === 'mutating' ? ask(`${method} ${target}`.trim(), '按设置逐项确认 / every action is confirmed') : undefined
}

/**
 * Whether a program reaches past the `cua` object. Such code could run system commands that neither these rules nor
 * the per-application consent of DSH would see. This is a text check that steers the model, not a sandbox.
 */
export function leavesComputerUse(program: string, helper?: string): boolean {
  // The action layer of this plugin only calls the `cua` object it is given.
  const code = helper === undefined ? program : program.replaceAll(`await import('${helper}')`, 'helper')
  if (/\bimport\s*\(|^\s*import\s|\brequire\s*\(|\beval\s*\(|\bFunction\s*\(|\bprocess\s*(?:\?\.|\.|\[)|\bglobal(?:This)?\s*(?:\?\.|\.|\[)|\bconstructor\b|\bfetch\s*\(|child_process|\bnode:/m.test(code)) return true
  // Aliases such as `const p = process` and escaped identifiers. Text to be typed may contain these words freely.
  const bare = code.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, '""')
  return /\b(?:process|globalThis|require|eval|Function)\b|\\u/.test(bare)
}
