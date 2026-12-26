import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Ui, parseTree, use, type App, type Cua } from '../src/desktop/ui.ts'
import { leavesComputerUse } from '../src/desktop/policy.ts'

const CHAT = `AX scope=window offsets=UTF-16 bounds=global-points
- [0] AXWindow "微信" bounds=[0.0,120.0,800.0,700.0]
  - [3] AXButton description="发送" actions=["AXPress"] bounds=[700.0,760.0,60.0,30.0]
  - [7] AXTextArea focused valueWritable=true selectionWritable=true "张三" = "你好 \\"x\\"" id="chat_input_field" bounds=[340.0,620.0,450.0,150.0]
  - [9] AXSecureTextField "密码" = "hunter2" bounds=[10.0,130.0,50.0,20.0]
  - AXStaticText "no id"`

function fake(tree = CHAT, options: { fail?: Record<string, string[]> } = {}) {
  const calls: string[] = [], shown: unknown[] = []
  const step = (name: string, ...args: unknown[]): Promise<never> => {
    const error = options.fail?.[name]?.shift()
    calls.push(`${name}${args.length ? ` ${JSON.stringify(args)}` : ''}${error ? ' !' : ''}`)
    return error ? Promise.reject(new Error(error)) : Promise.resolve({ dispatched: true } as never)
  }
  const win = { windowId: 'w', getScreenshot: () => Promise.resolve({ width: 1600, height: 1400 }), getAccessibilityTree: () => Promise.resolve(tree),
    click: (...a: unknown[]) => step('click', ...a), scroll: (...a: unknown[]) => step('scroll', ...a), drag: (...a: unknown[]) => step('drag', ...a), invoke: (id: string) => step('invoke', id), setValue: (...a: unknown[]) => step('setValue', ...a) }
  const app = { activate: () => step('activate'), show: () => step('show'), getWindow: () => Promise.resolve(win), getAccessibilityTree: () => Promise.resolve(tree), invoke: (id: string) => step('app.invoke', id),
    getWindows: () => Promise.resolve([{ windowId: 'bar', title: '', isOnScreen: true, bounds: { x: 0, y: 0, width: 1470, height: 37 } }, { windowId: 'w', title: '微信', isOnScreen: true, bounds: { x: 0, y: 120, width: 800, height: 700 } }]),
    paste: (text: string) => step('paste', text), typeText: (text: string) => step('typeText', text), pressKey: (...a: unknown[]) => step('pressKey', ...a) } as unknown as App
  return { calls, shown, ui: new Ui(app, (...values) => { shown.push(...values) }), app }
}

test('tree rows give name, value, focus and bounds, and never a password', () => {
  const [, send, input, secret] = parseTree(CHAT)
  assert.deepEqual([send?.name, send?.pressable], ['发送', true])
  assert.deepEqual([input?.name, input?.value, input?.focused, input?.editable], ['张三', '你好 "x"', true, true])
  assert.deepEqual([secret?.name, secret?.value], ['密码', ''])
  const [plain, empty] = parseTree('- [2] AXTextArea focused = "会议" id="a"\n- [4] AXTextArea "张三" value="" id="b"')
  assert.deepEqual([plain?.name, plain?.value, empty?.name, empty?.value], ['', '会议', '张三', ''])
})

test('see lists controls with screenshot pixel positions', async () => {
  const { ui, shown } = fake()
  await ui.see(0)
  assert.match(String(shown[0]), /Button "发送" @1460,1310/)
  assert.match(String(shown[0]), /TextArea "张三" @1130,1150 = .* \[focused\]/)
  assert.doesNotMatch(String(shown[0]), /hunter2/)
  assert.deepEqual(shown[1], { width: 1600, height: 1400 })
})

test('a stale snapshot is refreshed once; a system dialog is reached through accessibility', async () => {
  const stale = fake(CHAT, { fail: { click: ['STALE_SNAPSHOT: read'] } })
  await stale.ui.click(5, 6)
  assert.equal(stale.calls.filter(call => call.startsWith('click')).length, 2)
  const dialog = fake(CHAT, { fail: { click: ['NATIVE_ERROR: Accessibility resolve window ID failed with error -25201'] } })
  await dialog.ui.click(1460, 1310)
  assert.equal(dialog.calls.at(-1), 'app.invoke ["3"]')
  const other = fake(CHAT, { fail: { click: ['APP_ACCESS_DENIED'] } })
  await assert.rejects(other.ui.click(1, 1), /DENIED/)
})

test('text goes to the focus; without focus only a single input is chosen, and uncertain pastes are not repeated', async () => {
  const plain = fake()
  await plain.ui.type('你好', { enter: true })
  assert.deepEqual(plain.calls, ['paste ["你好"]', 'pressKey ["Return",[]]'])
  const unfocused = fake(CHAT, { fail: { paste: ['Accessibility element is disabled'] } })
  await unfocused.ui.type('你好')
  assert.match(unfocused.calls.join('\n'), /click \[\[1130,1150\].*\npaste/)
  const two = fake('- [8] AXTextField "搜索" bounds=[10.0,130.0,100.0,30.0]\n- [9] AXTextField "姓名" bounds=[10.0,230.0,100.0,30.0]', { fail: { paste: ['element is disabled'] } })
  await assert.rejects(two.ui.type('你好', { enter: true }), /No input has focus/)
  assert.ok(!two.calls.some(call => call.startsWith('pressKey')), 'Enter must not follow text that was not entered')
  const unsure = fake(CHAT, { fail: { paste: ['PASTE_NOT_CONSUMED'] } })
  await assert.rejects(unsure.ui.type('你好', { enter: true }), /see\(\) before/)
  assert.equal(unsure.calls.length, 1)
})

test('the app is brought to the front again after a pause, and digits are typed as keys', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 })
  const { ui, calls } = fake()
  await ui.type('1+2=')
  t.mock.timers.setTime(9000)
  await ui.type('你好')
  assert.deepEqual(calls, ['typeText ["1+2="]', 'activate', 'paste ["你好"]'])
})

test('clear verifies the result and falls back to the keyboard', async () => {
  const { ui, calls } = fake()
  await assert.rejects(ui.clear(), /could not be emptied/)
  assert.equal(calls[0], 'setValue ["7",""]')
  assert.ok(calls.includes('pressKey ["a",["command"]]'))
  const empty = fake(CHAT.replace(/= "你好[^i]*id=/, 'value="" id='))
  await empty.ui.clear()
  assert.deepEqual(empty.calls, [])
})

test('tap needs exactly one match', async () => {
  const { ui, calls } = fake()
  await ui.tap('发送')
  assert.equal(calls.at(-1), 'invoke ["3"]')
  await assert.rejects(ui.tap('没有'), /No control/)
  await assert.rejects(fake('- [1] AXButton "删除" bounds=[0.0,120.0,9.0,9.0]\n- [2] AXButton "删除" bounds=[0.0,150.0,9.0,9.0]').ui.tap('删除'), /2 controls/)
})

test('key names are normalised and long scrolls are split', async () => {
  const { ui, calls } = fake()
  await ui.key('cmd+shift+n'); await ui.key('esc')
  assert.deepEqual(calls, ['pressKey ["n",["command","shift"]]', 'pressKey ["Escape",[]]'])
  await assert.rejects(ui.key('hyper+x'), /modifier/)
  await ui.scroll(1, 2, 25)
  assert.deepEqual(calls.filter(call => call.startsWith('scroll')).map(call => /LinesY":(-?\d+)/.exec(call)?.[1]), ['-10', '-10', '-5'])
})

test('a localised name that does not resolve is looked up, and ambiguity is refused', async () => {
  const { app } = fake()
  const cua = (names: string[]): Cua => ({ getApp: name => name === 'id0' ? Promise.resolve(app) : Promise.reject(new Error('APP_UNAVAILABLE: No running or installed application matches selector')), findApps: () => Promise.resolve(names.map((displayName, i) => ({ id: `id${i}`, displayName }))) })
  assert.ok(await use(cua(['微信', '微信流']), () => {}, '微信'))
  await assert.rejects(use(cua(['微信流', '微信助手']), () => {}, '微信'), /Similar apps: 微信流/)
})

test('only the helper import is accepted when access is restricted', () => {
  const helper = 'file:///x/ui.js'
  assert.ok(!leavesComputerUse(`var { use } = await import('${helper}'); await use(cua, inspect, 'a')`, helper))
  assert.ok(leavesComputerUse(`await import('${helper}'); await import('node:fs')`, helper))
  assert.ok(leavesComputerUse(`await import('file:///x/other.js')`, helper))
})
