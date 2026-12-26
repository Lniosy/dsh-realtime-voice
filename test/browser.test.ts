import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test, type TestContext } from 'node:test'
import { browserRisk } from '../src/agent/actions.ts'
import { ChromiumBackend } from '../src/browser/chromium.ts'
import { maskSecrets } from '../src/browser/facts.ts'
import { EgoBackend } from '../src/browser/ego.ts'
import type { BrowserBackend } from '../src/browser/types.ts'
import { fixtureServer } from './helpers.ts'

let site: Awaited<ReturnType<typeof fixtureServer>>
before(async () => { site = await fixtureServer() })
after(() => site.close())
const live = (): AbortSignal => AbortSignal.timeout(30_000)

/** Same behaviour is required of both backends. `ref` reads the ref on the snapshot line that matches. */
async function contract(t: TestContext, browser: BrowserBackend, ref: (snapshot: string, name: string) => string): Promise<void> {
  const find = async (name: string): Promise<string> => ref(await browser.snapshot(live()) ?? '', name)
  const output = async (): Promise<string> => /(?:safe|search:|submitted:|deleted|sent:|canvas|none)[^\s"\]]*/.exec((await browser.snapshot(live()) ?? '').split('新标签页').at(-1) ?? '')?.[0] ?? ''
  assert.equal(await browser.snapshot(live()), undefined)
  await browser.perform({ type: 'navigate', url: site.url }, live())

  await t.test('snapshot shows the page but not password values', async () => {
    const snapshot = await browser.snapshot(live()) ?? ''
    assert.match(snapshot, /语音测试页/)
    assert.doesNotMatch(snapshot, /hunter2|4111222233334444|\b907\b/)
  })
  await t.test('ordinary click', async () => {
    const action = { type: 'click', ref: await find('展开详情') } as const
    assert.equal(browserRisk(action, await browser.inspect(action, live())), undefined)
    await browser.perform(action, live())
    assert.equal(await output(), 'safe')
  })
  await t.test('search with Enter needs no confirmation', async () => {
    const action = { type: 'type', ref: await find('搜索'), text: '天气 "引号" \\ `x`', submit: true } as const
    const facts = await browser.inspect(action, live())
    assert.equal(facts?.search, true)
    assert.equal(browserRisk(action, facts), undefined)
    await browser.perform(action, live())
    assert.match(await output(), /^search:天气/)
  })
  await t.test('form submit, icon-only delete, password and chat Enter are recognised as risky', async () => {
    const submit = { type: 'click', ref: await find('下一步') } as const
    assert.equal((await browser.inspect(submit, live()))?.submits, true)
    assert.ok(browserRisk(submit, await browser.inspect(submit, live())))
    const remove = { type: 'click', ref: await find('删除') } as const
    assert.ok(browserRisk(remove, await browser.inspect(remove, live())))
    const password = { type: 'type', ref: await find('密码'), text: 'x', submit: false } as const
    assert.equal((await browser.inspect(password, live()))?.sensitive, true)
    const chat = { type: 'type', ref: await find('消息'), text: 'hi', submit: true } as const
    assert.ok(browserRisk(chat, await browser.inspect(chat, live())))
  })
  await t.test('select, canvas, scroll and submit', async () => {
    await browser.perform({ type: 'select', ref: await find('城市'), value: '上海' }, live())
    await browser.perform({ type: 'click', ref: await find('画布') }, live())
    assert.equal(await output(), 'canvas')
    await browser.perform({ type: 'click', ref: await find('下一步') }, live())
    assert.equal(await output(), 'submitted:sh')
    await browser.perform({ type: 'scroll', direction: 'down', pages: 1 }, live())
    await browser.perform({ type: 'scroll', direction: 'up', pages: 2 }, live())
  })
  await t.test('abort stops a pending operation quickly', async () => {
    const abort = new AbortController()
    const started = Date.now()
    const pending = browser.perform({ type: 'click', ref: '99999' }, abort.signal)
    setTimeout(() => { abort.abort(new Error('interrupted')) }, 50)
    await assert.rejects(pending)
    assert.ok(Date.now() - started < 3000)
  })
  await t.test('a link that opens a tab moves control to it', async () => {
    await browser.perform({ type: 'click', ref: await find('新标签页') }, live())
    let snapshot = ''
    for (let i = 0; i < 20 && !snapshot.includes('第二页内容'); i++) snapshot = await browser.snapshot(live()) ?? ''
    assert.match(snapshot, /第二页内容/)
  })
}

test('Chromium backend', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'dsh-voice-test-'))
  const browser = new ChromiumBackend({ mode: 'launch', endpoint: '', channel: '', executablePath: '', userDataDir: profile, headless: true }, profile)
  t.after(async () => { await browser.dispose(); await rm(profile, { recursive: true, force: true, maxRetries: 5 }) })
  const status = await browser.probe()
  if (!status.available) { t.skip(status.detail); return }
  await contract(t, browser, (snapshot, name) => {
    const line = snapshot.split('\n').find(row => row.includes(name) && /\[ref=/.test(row) && /(button|link|textbox|searchbox|combobox) /.test(row))
    return /\[ref=([^\]]+)\]/.exec(line ?? '')?.[1] ?? assert.fail(`no ref for ${name}\n${snapshot}`)
  })
})

test('ego backend', async (t) => {
  const browser = new EgoBackend({ command: '', timeoutMs: 30_000 })
  t.after(() => browser.dispose())
  const status = await browser.probe()
  if (!status.available) { t.skip(status.detail); return }
  await contract(t, browser, (snapshot, name) => {
    const rows = snapshot.split('\n')
    // Text of an unnamed control (placeholder, label, icon title) is printed beside it, not on its own line.
    const at = rows.findIndex(row => row.includes(name))
    const line = [rows[at], rows[at - 1], rows[at + 1]].find(row => /@\d+/.test(row ?? '') && !/^root/.test(row ?? ''))
    return /@(\d+)/.exec(line ?? '')?.[1] ?? assert.fail(`no ref for ${name}\n${snapshot}`)
  })
})

test('a missing ego installation is reported, not thrown', async () => {
  const browser = new EgoBackend({ command: '/nonexistent/ego-browser', timeoutMs: 1000 })
  assert.equal((await browser.probe()).available, false)
  await assert.rejects(browser.perform({ type: 'navigate', url: 'https://example.com/' }, live()), /ego lite/)
})

test('secret values are masked exactly, and all values when secrets are unknown', () => {
  const snapshot = '- textbox "PIN" [ref=e1]: "12"\n- textbox "Age" [active] [ref=e2] [cursor=pointer]: "12a"\n- text: 12 items\n- paragraph [ref=e3]: token abcdef99'
  assert.equal(maskSecrets(snapshot, ['12', 'abcdef99']),
    '- textbox "PIN" [ref=e1]: [hidden]\n- textbox "Age" [active] [ref=e2] [cursor=pointer]: "12a"\n- text: 12 items\n- paragraph [ref=e3]: token [hidden]')
  assert.match(maskSecrets(snapshot, undefined), /"Age".*: \[hidden\]/)
})
