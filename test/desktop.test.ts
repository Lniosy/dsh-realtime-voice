import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { DesktopHooks } from '../src/agent/loop.ts'
import { DesktopBackend, type AskInPanel } from '../src/desktop/dsh-cua.ts'
import { ElementLabels, judgeOperation, leavesComputerUse } from '../src/desktop/policy.ts'
import { until } from './helpers.ts'

type Listener = (...args: never[]) => unknown
const live = (): AbortSignal => new AbortController().signal
const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 5) })
const followed = (h: { sent: unknown[] }): Promise<void> => until(() => h.sent.length > 0)

const hooks = (answer: boolean | (() => Promise<boolean>) = true, asked: string[] = []): DesktopHooks => ({
  gate: () => Promise.resolve(), action: () => () => {}, policy: 'risky', access: 'ask',
  confirm: (request) => { asked.push(request.summary); return typeof answer === 'function' ? answer() : Promise.resolve(answer) } })
const noPanel: AskInPanel = () => Promise.resolve(undefined)
const make = (h: { ctx: Context }, id: string | null = null, platform: NodeJS.Platform = 'darwin', ask: AskInPanel = noPanel) => new DesktopBackend(h.ctx, () => id, ask, platform)

function host(options: { tool?: boolean; status?: string } = {}) {
  const listeners = new Map<string, Listener>()
  const emit = (name: string, ...args: unknown[]): unknown => (listeners.get(name) as ((...args: unknown[]) => unknown) | undefined)?.(...args)
  const cancels: unknown[][] = []
  const sent: { id: string; content: { text: string }[]; source: unknown }[] = []
  const agent = (id: string, origin?: string) => ({ id, status: options.status ?? 'idle', session: { header: { origin } },
    followup: (message: never) => { sent.push(message) }, cancel: (...args: unknown[]) => { cancels.push(args) } })
  const agents = [agent('old'), agent('new'), agent('child', 'subagent')]
  const services: Record<string, unknown> = { agents: { list: () => agents }, tools: { get: () => options.tool === false ? undefined : {} } }
  const ctx = { get: (key: string) => services[key], on: (name: string, listener: Listener) => { listeners.set(name, listener) } } as unknown as Context
  const target = agents[1] as ReturnType<typeof agent>
  return { ctx, emit, cancels, sent, target,
    claim: (turn = 7) => emit('agent/inbox/claimed', { agent: target, message: sent.at(-1), turn }),
    say: (text: string, turn = 7) => emit('session/event', target.session, { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } }),
    end: (kind = 'completed', turn = 7) => emit('session/event', target.session, { type: 'turn/end', data: { turn, reason: { kind, error: { message: 'boom' } } } }),
    exec: (patch: object = {}) => emit('tools/pre-execute', { agent: target, name: 'cua_run_code', arguments: { code: 'x', description: 'd' }, signal: live(), ...patch },
      () => Promise.resolve({ kind: 'allow' })) as Promise<{ kind: string }>,
    op: (method: string, params: object = {}) => emit('tools/pre-execute', { agent: target, name: 'cua', parent: {}, arguments: { method, params }, signal: live() },
      () => Promise.resolve({ kind: 'allow' })) as Promise<{ kind: string }>,
    tree: (tree: string) => emit('tools/result', { agent: target, name: 'cua', parent: {}, arguments: { method: 'getState', params: { appHandle: 'a' } } }, { isError: false, value: { tree } }),
    question: (patch: object = {}) => emit('user-questions/request', { agent: target, questions: [{ id: 'cua-app-access', question: 'Allow WeChat?', options: ['Allow for this session', 'Deny', 'Always allow', 'Always deny'].map(label => ({ label })),
      intent: { kind: 'approval', subject: { name: '微信' } }, ...patch }] }, () => Promise.resolve('host')) as Promise<unknown> }
}

test('an instruction is one user turn of the newest root session, and returns its closing text', async () => {
  const h = host()
  const result = make(h).run('打开备忘录', hooks(), live())
  await followed(h)
  assert.match(h.sent[0]?.content[0]?.text ?? '', /^打开备忘录\n/)
  assert.deepEqual(h.sent[0]?.source, { kind: 'user' })
  h.claim(); h.say('先看看'); h.say('别的回合', 6); h.end('completed', 6); h.say('已打开'); h.say('<thinking> </thinking>'); h.end()
  assert.equal(await result, '已打开')
})

test('during the turn only cua_run_code runs, without a prompt; other turns are untouched', async () => {
  const h = host()
  const backend = make(h)
  assert.equal((await h.exec({ name: 'bash' })).kind, 'allow')
  const asked: string[] = []
  const result = backend.run('x', hooks(true, asked), live())
  await followed(h)
  h.claim()
  assert.equal((await h.exec()).kind, 'allow')
  assert.equal((await h.exec({ name: 'bash' })).kind, 'deny')
  assert.equal((await h.exec({ arguments: { code: 'const cp = await import("node:child_process")', description: 'd' } })).kind, 'deny')
  assert.equal((await h.exec({ name: 'bash', agent: {} })).kind, 'allow')
  assert.deepEqual(h.cancels, [], 'a rejected program lets the model try again')
  assert.deepEqual(asked, [])
  h.end()
  await result
  assert.equal((await h.exec({ name: 'bash' })).kind, 'allow')
})

test('opening an app and typing need no prompt; Enter does', async () => {
  const h = host()
  const asked: string[] = []
  const result = make(h).run('在微信里找张三', hooks(true, asked), live())
  await followed(h)
  h.claim()
  h.tree('- [3] AXButton "搜索"\n- [4] AXButton "发送"')
  for (const [method, params] of [['getApp', {}], ['activate', {}], ['getState', {}], ['invoke', { appHandle: 'a', elementId: '3' }], ['typeText', { text: '张三' }]] as const) {
    assert.equal((await h.op(method, params)).kind, 'allow')
  }
  assert.deepEqual(asked, [])
  await h.op('pressKey', { key: 'Return' })
  await h.op('invoke', { appHandle: 'a', elementId: '4' })
  assert.equal(asked.length, 2)
  h.end(); await result
})

test('clicks on unnamed targets are asked once per instruction, unless the task is sensitive', async () => {
  for (const [instruction, times] of [['打开朋友圈', 1], ['把余额转账给他', 3]] as const) {
    const h = host()
    const asked: string[] = []
    const result = make(h).run(instruction, hooks(true, asked), live())
    await followed(h)
    h.claim()
    for (let i = 0; i < 3; i++) await h.op('click', { appHandle: 'a', x: i, y: 1 })
    assert.equal(asked.length, times, instruction)
    h.end(); await result
  }
})

test('a declined or failed approval denies the operation and ends the turn', async () => {
  for (const answer of [false, () => Promise.reject(new Error('panel gone'))]) {
    const h = host()
    const result = make(h).run('x', hooks(answer), live())
    await followed(h)
    h.claim()
    assert.equal((await h.op('pressKey', { key: 'Return' })).kind, 'deny')
    assert.deepEqual(h.cancels.at(-1)?.[1], { keepInbox: true })
    h.end('aborted')
    await assert.rejects(result, /未获确认/)
  }
})

test('application access is asked in the panel and passes on exactly the chosen answer', async () => {
  const h = host()
  const seen: string[][] = []
  let answer: string | undefined = 'Always allow'
  const result = make(h, null, 'darwin', (request) => { seen.push([request.summary, ...(request.choices ?? []).map(choice => choice.id)]); return Promise.resolve(answer) }).run('打开微信', hooks(), live())
  assert.equal(await h.question(), 'host', 'questions before the turn belong to the host')
  await followed(h)
  h.claim()
  assert.deepEqual(await h.question(), { answers: [{ id: 'cua-app-access', selected: ['Always allow'] }] })
  assert.deepEqual(seen, [['允许操作“微信”', 'Always allow', 'Allow for this session', 'Deny']])
  assert.equal(await h.question({ id: 'other', intent: undefined }), 'host')
  answer = undefined
  assert.equal(await h.question(), 'host', 'without a panel the host asks')
  answer = 'Deny'
  await h.question()
  assert.equal(h.cancels.length, 1)
  h.end('aborted')
  await assert.rejects(result, /未授权/)
})

test('full access grants app access for the session and runs every operation without a prompt', async () => {
  const h = host()
  const asked: string[] = [], shown: string[] = []
  const result = make(h, null, 'darwin', () => assert.fail('must not ask')).run('给张三发消息', { ...hooks(true, asked), policy: 'never', access: 'full', action: (text) => { shown.push(text); return () => {} } }, live())
  await followed(h)
  h.claim()
  assert.deepEqual(await h.question(), { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
  for (const [method, params] of [['getState', {}], ['paste', { text: '你好' }], ['pressKey', { key: 'Return' }]] as const) assert.equal((await h.op(method, params)).kind, 'allow')
  assert.deepEqual(asked, [])
  assert.deepEqual(shown, ['桌面：输入 “你好”', '桌面：按键 Return'])
  assert.equal(await h.question({ id: 'other', intent: undefined }), 'host', 'questions of the model still reach the user')
  assert.equal(await h.question({ id: 'shell-approval' }), 'host', 'approvals of other tools are never granted here')
  h.end(); await result
})

test('ask with never still restricts tools and asks app consent, but does not prompt for Return', async () => {
  const h = host()
  const asked: string[] = []
  const seen: string[][] = []
  const result = make(h, null, 'darwin', (request) => { seen.push([request.summary, ...(request.choices ?? []).map(choice => choice.id)]); return Promise.resolve('Allow for this session') })
    .run('打开备忘录', { ...hooks(true, asked), policy: 'never' }, live())
  await followed(h)
  assert.match(h.sent[0]?.content[0]?.text ?? '', /只能使用 cua_run_code/)
  h.claim()
  assert.equal((await h.exec({ name: 'bash' })).kind, 'deny')
  assert.equal((await h.exec({ arguments: { code: 'const cp = await import("node:child_process")', description: 'd' } })).kind, 'deny')
  assert.deepEqual(await h.question(), { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
  assert.deepEqual(seen, [['允许操作“微信”', 'Always allow', 'Allow for this session', 'Deny']])
  assert.equal((await h.op('pressKey', { key: 'Return' })).kind, 'allow')
  assert.deepEqual(asked, [])
  h.end(); await result
})

test('operation rules', () => {
  const labels = new ElementLabels()
  labels.record({ appHandle: 'a' }, '- [1] AXButton "删除聊天"\n  - [12] AXButton\n- [2] AXSecureTextField "密码"')
  labels.record({ appHandle: 'a' }, '~7 AXButton "Send"')
  const judge = (method: string, params: object = {}, policy: 'risky' | 'mutating' | 'never' = 'risky') => judgeOperation({ method, params: { appHandle: 'a', ...params } }, policy, labels, '看看')
  assert.equal(judge('invoke', { elementId: '1' })?.once, false)
  assert.equal(judge('click', { elementId: '7' })?.once, false)
  assert.equal(judge('click', { elementId: '12' })?.once, true, 'a role alone is not a name')
  assert.equal(judge('invoke', { elementId: '1', appHandle: 'b' })?.once, true, 'ids of another app do not match')
  assert.ok(judge('setValue', { elementId: '2', value: 'x' }))
  assert.ok(judge('typeText', { text: 'hi\n' }))
  assert.ok(judge('somethingNew'))
  assert.equal(judge('scroll'), undefined)
  assert.ok(judge('scroll', {}, 'mutating'))
  assert.equal(judge('invoke', { elementId: '1' }, 'never'), undefined)
})

test('programs that leave the cua object are recognised, typed text is not', () => {
  for (const code of ["const fs = await import('node:fs')", "require('fs')", 'process.exit()', 'const p = process; p.exit()', 'globalThis["pro" + "cess"]', 'cua.constructor', 'fetch("https://a.test")', 'pr\\u006fcess']) {
    assert.ok(leavesComputerUse(code), code)
  }
  for (const code of ["const app = await cua.getApp('微信'); await app.activate()", 'await app.typeText("review the import process")']) assert.ok(!leavesComputerUse(code), code)
})

test('abort cancels the turn and waits for it to end; an unstarted instruction is withdrawn', async () => {
  const h = host()
  const abort = new AbortController()
  let settled = false
  const result = make(h).run('x', hooks(), abort.signal).finally(() => { settled = true })
  result.catch(() => {})
  await followed(h)
  h.claim(); abort.abort(new Error('interrupted')); await settle()
  assert.deepEqual(h.cancels, [[{ kind: 'user' }, { keepInbox: true }]])
  assert.equal(settled, false)
  h.end('aborted')
  await assert.rejects(result, /interrupted/)

  const early = host()
  const stop = new AbortController()
  const pending = make(early).run('x', hooks(), stop.signal)
  pending.catch(() => {})
  await followed(early)
  stop.abort(new Error('interrupted'))
  await assert.rejects(pending, /interrupted/)
  assert.deepEqual(early.cancels, [[{ kind: 'user' }, { keepInbox: false }]])
})

test('a session failure is reported', async () => {
  const h = host()
  const result = make(h).run('x', hooks(), live())
  await followed(h)
  h.claim(); h.end('error')
  await assert.rejects(result, /boom/)
})

test('a desktop turn lowers effort to low and restores the previous selection afterwards', async () => {
  const h = host()
  let selection = { provider: 'p', model: 'm', reasoningEffort: 'high' as string | undefined }
  const selects: typeof selection[] = []
  Object.assign(h.target, { model: {
    current: () => selection,
    select: (next: typeof selection) => { selects.push({ ...next }); selection = { ...next } },
  } })
  ;(h.ctx as unknown as { get: (key: string) => unknown }).get = ((original) => (key: string) =>
    key === 'llm' ? { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }) } : original(key)
  )(h.ctx.get.bind(h.ctx))
  const result = make(h).run('打开备忘录', hooks(), live())
  await settle()
  assert.equal(selection.reasoningEffort, 'low')
  await followed(h)
  h.claim(); h.end()
  assert.equal(await result, '完成 / done')
  assert.equal(selection.reasoningEffort, 'high')
  assert.equal(selects[0]?.reasoningEffort, 'low')
})

test('a user model change during the desktop turn is kept', async () => {
  const h = host()
  let selection = { provider: 'p', model: 'm', reasoningEffort: 'high' as string | undefined }
  Object.assign(h.target, { model: {
    current: () => selection,
    select: (next: typeof selection) => { selection = { ...next } },
  } })
  ;(h.ctx as unknown as { get: (key: string) => unknown }).get = ((original) => (key: string) =>
    key === 'llm' ? { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }) } : original(key)
  )(h.ctx.get.bind(h.ctx))
  const result = make(h).run('打开备忘录', hooks(), live())
  await settle()
  selection = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  await followed(h)
  h.claim(); h.end()
  await result
  assert.equal(selection.reasoningEffort, 'high')
})

test('effort switching failures do not prevent the desktop turn, and agents without model still run', async () => {
  const broken = host()
  Object.assign(broken.target, { model: { current: () => { throw new Error('no model') }, select: () => { throw new Error('no') } } })
  const first = make(broken).run('x', hooks(), live())
  await followed(broken)
  broken.claim(); broken.say('好'); broken.end()
  assert.equal(await first, '好')

  const plain = host()
  const second = make(plain).run('x', hooks(), live())
  await followed(plain)
  plain.claim(); plain.say('也好'); plain.end()
  assert.equal(await second, '也好')
})

test('a session that already thinks less than low is not raised', async () => {
  const h = host()
  const selects: unknown[] = []
  Object.assign(h.target, { model: { current: () => ({ provider: 'p', model: 'm', reasoningEffort: 'off' }), select: (next: unknown) => { selects.push(next) } } })
  ;(h.ctx as unknown as { get: (key: string) => unknown }).get = ((original) => (key: string) =>
    key === 'llm' ? { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] } }) } : original(key)
  )(h.ctx.get.bind(h.ctx))
  const result = make(h).run('x', hooks(), live())
  await followed(h)
  h.claim(); h.say('ok'); h.end()
  assert.equal(await result, 'ok')
  assert.deepEqual(selects, [])
})

test('stopping while the model is looked up neither cancels the session nor queues the message', async () => {
  const h = host()
  let cancels = 0
  let followups = 0
  Object.assign(h.target, {
    cancel: () => { cancels++ }, followup: () => { followups++ },
    model: { current: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }), select: () => { assert.fail('must not select') } },
  })
  ;(h.ctx as unknown as { get: (key: string) => unknown }).get = ((original) => (key: string) =>
    key === 'llm' ? { resolveModelInfo: () => new Promise(() => {}) } : original(key)
  )(h.ctx.get.bind(h.ctx))
  const stop = new AbortController()
  const result = make(h).run('x', hooks(), stop.signal)
  await settle()
  stop.abort(new Error('stopped'))
  await assert.rejects(result, /stopped/)
  assert.deepEqual([cancels, followups], [0, 0])
})

test('an empty desktop reasoningEffort leaves the session selection alone', async () => {
  const h = host()
  let selection = { provider: 'p', model: 'm', reasoningEffort: 'high' as string | undefined }
  Object.assign(h.target, { model: {
    current: () => selection,
    select: (next: typeof selection) => { selection = { ...next } },
  } })
  const backend = new DesktopBackend(h.ctx, () => null, noPanel, 'darwin', '')
  const result = backend.run('x', hooks(), live())
  await settle()
  assert.equal(selection.reasoningEffort, 'high')
  await followed(h)
  h.claim(); h.say('ok'); h.end()
  assert.equal(await result, 'ok')
})

test('unsupported platforms, missing tools and busy sessions explain themselves', async () => {
  const status = (h: ReturnType<typeof host>, platform: NodeJS.Platform, id: string | null = null) => make(h, id, platform)
  assert.match(status(host(), 'linux').status().detail, /macOS/)
  assert.match(status(host({ tool: false }), 'darwin').status().detail, /Computer Use/)
  assert.match(status(host(), 'darwin', 'gone').status().detail, /会话/)
  await assert.rejects(status(host({ status: 'running' }), 'darwin').run('x', hooks(), live()), /正在运行/)
})
