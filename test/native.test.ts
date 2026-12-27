import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { createNativeDesktop, type NativeChild } from '../src/desktop/native.ts'
import { VoiceError } from '../src/util.ts'

const live = (): AbortSignal => new AbortController().signal

interface FakeOptions {
  delayMs?: number
  crashOn?: string
  hangOn?: string
  staleOn?: string
  accessibility?: boolean
  screenRecording?: boolean
  ignoreCancel?: boolean
  actThenHang?: boolean
}

function fakeHelper(options: FakeOptions = {}) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emitter = new EventEmitter()
  const seen: { id: number; method: string; params: Record<string, unknown> }[] = []
  let cancelled = new Set<number>()
  let closed = false
  const child: NativeChild = {
    stdin, stdout,
    kill: () => { close(); return true },
    on: (event, listener) => { emitter.on(event, listener as never); return child },
  }
  const close = (): void => {
    if (closed) return
    closed = true
    stdin.end(); stdout.end()
    emitter.emit('exit', 1, null)
  }
  let buf = ''
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    for (;;) {
      const cut = buf.indexOf('\n')
      if (cut < 0) break
      const line = buf.slice(0, cut)
      buf = buf.slice(cut + 1)
      if (line.trim() === '') continue
      const req = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> }
      seen.push(req)
      if (req.method === 'cancel') {
        const target = Number(req.params.id)
        cancelled.add(target)
        stdout.write(`${JSON.stringify({ id: req.id, result: { ok: true } })}\n`)
        if (!options.ignoreCancel && !options.hangOn) stdout.write(`${JSON.stringify({ id: target, error: { code: 'NOT_ACTED', message: 'cancelled' } })}\n`)
        continue
      }
      const reply = (): void => {
        if (closed) return
        if (cancelled.has(req.id) && !options.ignoreCancel) return
        if (options.crashOn === req.method) { close(); return }
        if (options.hangOn === req.method) return
        if (options.staleOn === req.method) {
          stdout.write(`${JSON.stringify({ id: req.id, error: { code: 'STALE_VIEW', message: 'changed' } })}\n`)
          return
        }
        if (req.method === 'status' || req.method === 'requestPermissions') {
          stdout.write(`${JSON.stringify({ id: req.id, result: { accessibility: options.accessibility !== false, screenRecording: options.screenRecording !== false } })}\n`)
          return
        }
        if (req.method === 'apps') {
          stdout.write(`${JSON.stringify({ id: req.id, result: [{ name: 'WeChat', bundleId: 'com.tencent.xinWeChat', names: ['WeChat', '微信'] }] })}\n`)
          return
        }
        if (req.method === 'observe') {
          stdout.write(`${JSON.stringify({ id: req.id, result: { id: 'v1', app: 'Notes', bundleId: 'com.apple.Notes', title: 'Notes', elements: [{ id: 1, role: 'Button', text: 'OK', source: 'ax', editable: false, box: [1, 2, 3, 4] }] } })}\n`)
          return
        }
        if (options.actThenHang && ['click', 'type', 'key', 'scroll', 'open'].includes(req.method)) return
        stdout.write(`${JSON.stringify({ id: req.id, result: { ok: true } })}\n`)
      }
      const slow = options.delayMs && ['click', 'type', 'key', 'scroll', 'open'].includes(req.method)
      if (slow) setTimeout(reply, options.delayMs)
      else reply()
    }
  })
  return { child, seen, close }
}

const make = (options: FakeOptions = {}, extra: { timeoutMs?: number; platform?: NodeJS.Platform; binary?: string } = {}) => {
  const fake = fakeHelper(options)
  const desktop = createNativeDesktop({
    spawn: () => fake.child, timeoutMs: extra.timeoutMs ?? 500, platform: extra.platform ?? 'darwin', binary: extra.binary ?? '/fake/voice-helper',
  })
  return { desktop, fake }
}

test('status is unavailable off macOS and when the binary is missing, and never throws', () => {
  const linux = createNativeDesktop({ platform: 'linux', binary: '/no/such/helper' })
  assert.equal(linux.status().available, false)
  assert.match(linux.status().detail, /macOS/)
  const missing = createNativeDesktop({ platform: 'darwin', binary: '/no/such/voice-helper' })
  assert.equal(missing.status().available, false)
  assert.match(missing.status().detail, /missing|未找到/)
})

test('protocol maps helper results onto FastDesktop', async () => {
  const { desktop, fake } = make()
  const apps = await desktop.apps(live())
  assert.equal(apps[0]?.bundleId, 'com.tencent.xinWeChat')
  assert.ok(apps[0]?.names.includes('微信'))
  const view = await desktop.observe(live())
  assert.equal(view.elements[0]?.text, 'OK')
  await desktop.click(view.id, 1, {}, live())
  await desktop.type(view.id, 1, 'hi', false, live())
  await desktop.key(view.id, 'enter', live())
  await desktop.scroll(view.id, 2, live())
  await desktop.open('com.apple.Notes', live())
  assert.deepEqual(fake.seen.filter(item => item.method !== 'status' && item.method !== 'cancel').map(item => item.method),
    ['apps', 'observe', 'click', 'type', 'key', 'scroll', 'open'])
  await desktop.dispose()
})

test('missing accessibility is reported and actions are NOT_ACTED', async () => {
  const { desktop } = make({ accessibility: false })
  await assert.rejects(() => desktop.observe(live()), (error: unknown) => error instanceof VoiceError && error.code === 'NOT_ACTED')
  assert.equal(desktop.status().available, false)
  assert.match(desktop.status().detail, /辅助功能|Accessibility/)
  await desktop.dispose()
})

test('STALE_VIEW from the helper is preserved and nothing is retried', async () => {
  const { desktop, fake } = make({ staleOn: 'click' })
  await desktop.observe(live())
  await assert.rejects(() => desktop.click('v1', 1, {}, live()), (error: unknown) => error instanceof VoiceError && error.code === 'STALE_VIEW')
  assert.equal(fake.seen.filter(item => item.method === 'click').length, 1)
  await desktop.dispose()
})

test('a crash during an action is ACTION_UNKNOWN and the next call restarts without retrying', async () => {
  let generation = 0
  const fakes = [fakeHelper({ crashOn: 'click' }), fakeHelper()]
  const desktop = createNativeDesktop({
    spawn: () => fakes[Math.min(generation++, fakes.length - 1)]!.child, timeoutMs: 500, platform: 'darwin', binary: '/fake/voice-helper',
  })
  await desktop.observe(live())
  await assert.rejects(() => desktop.click('v1', 1, {}, live()), (error: unknown) => error instanceof VoiceError && error.code === 'ACTION_UNKNOWN')
  const apps = await desktop.apps(live())
  assert.equal(apps.length, 1)
  assert.equal(fakes[0]?.seen.filter(item => item.method === 'click').length, 1)
  assert.equal(fakes[1]?.seen.filter(item => item.method === 'click').length, 0)
  await desktop.dispose()
})

test('an action timeout is ACTION_UNKNOWN; a read timeout is TIMEOUT', async () => {
  const hung = make({ hangOn: 'click' }, { timeoutMs: 40 })
  await hung.desktop.observe(live())
  await assert.rejects(() => hung.desktop.click('v1', 1, {}, live()), (error: unknown) => error instanceof VoiceError && error.code === 'ACTION_UNKNOWN')
  await hung.desktop.dispose()
  const slow = make({ hangOn: 'observe' }, { timeoutMs: 40 })
  await assert.rejects(() => slow.desktop.observe(live()), (error: unknown) => error instanceof VoiceError && error.code === 'TIMEOUT')
  await slow.desktop.dispose()
})

test('abort before send is NOT_ACTED; abort after send is ACTION_UNKNOWN unless the helper confirms cancel', async () => {
  const early = new AbortController()
  early.abort()
  const ready = make()
  await assert.rejects(() => ready.desktop.click('v1', 1, {}, early.signal), (error: unknown) => error instanceof VoiceError && error.code === 'NOT_ACTED')
  assert.equal(ready.fake.seen.filter(item => item.method === 'click').length, 0)
  await ready.desktop.dispose()

  const confirmed = make({ delayMs: 80 })
  const ac = new AbortController()
  const pending = confirmed.desktop.click('v1', 1, {}, ac.signal)
  await new Promise(resolve => { setTimeout(resolve, 20) })
  ac.abort()
  await assert.rejects(() => pending, (error: unknown) => error instanceof VoiceError && (error.code === 'NOT_ACTED' || error.code === 'ACTION_UNKNOWN'))
  assert.ok(confirmed.fake.seen.some(item => item.method === 'cancel'))
  await confirmed.desktop.dispose()

  const unknown = make({ delayMs: 80, ignoreCancel: true })
  const ac2 = new AbortController()
  const pending2 = unknown.desktop.click('v1', 1, {}, ac2.signal)
  await new Promise(resolve => { setTimeout(resolve, 20) })
  ac2.abort()
  await assert.rejects(() => pending2, (error: unknown) => error instanceof VoiceError && error.code === 'ACTION_UNKNOWN')
  await unknown.desktop.dispose()
})

test('unavailable methods reject with NOT_ACTED and do not throw from status', async () => {
  const desktop = createNativeDesktop({ platform: 'linux' })
  assert.equal(desktop.status().available, false)
  await assert.rejects(() => desktop.apps(live()), (error: unknown) => error instanceof VoiceError && error.code === 'NOT_ACTED')
  await desktop.dispose()
})

test('stdout split inside a Chinese character still parses', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emitter = new EventEmitter()
  const child: NativeChild = {
    stdin, stdout, kill: () => true,
    on: (event, listener) => { emitter.on(event, listener as never); return child },
  }
  stdin.on('data', (chunk: Buffer) => {
    const req = JSON.parse(chunk.toString('utf8').trim()) as { id: number; method: string }
    const body = Buffer.from(`${JSON.stringify({ id: req.id, result: req.method === 'status' ? { accessibility: true, screenRecording: true } : [{ name: '微信', bundleId: 'com.tencent.xinWeChat', names: ['微信'] }] })}\n`, 'utf8')
    const cut = body.indexOf(Buffer.from('微'))
    if (req.method === 'apps' && cut >= 0) { stdout.write(body.subarray(0, cut + 1)); stdout.write(body.subarray(cut + 1)); return }
    stdout.write(body)
  })
  const desktop = createNativeDesktop({ spawn: () => child, platform: 'darwin', binary: '/fake', timeoutMs: 500 })
  const apps = await desktop.apps(live())
  assert.equal(apps[0]?.name, '微信')
  await desktop.dispose()
})

test('a status probe failure before an action is NOT_ACTED', async () => {
  const { desktop } = make({ crashOn: 'status' })
  await assert.rejects(() => desktop.click('v1', 1, {}, live()), (error: unknown) => error instanceof VoiceError && error.code === 'NOT_ACTED')
  await desktop.dispose()
})

test('an old helper exit does not drop a newer process', async () => {
  const first = fakeHelper({ crashOn: 'apps' })
  const second = fakeHelper()
  let n = 0
  const desktop = createNativeDesktop({ spawn: () => (++n === 1 ? first.child : second.child), platform: 'darwin', binary: '/fake', timeoutMs: 500 })
  await assert.rejects(() => desktop.apps(live()))
  const apps = await desktop.apps(live())
  first.close()
  assert.equal((await desktop.apps(live())).length, 1)
  assert.equal(apps[0]?.bundleId, 'com.tencent.xinWeChat')
  await desktop.dispose()
})

test('status recovers after a later probe sees accessibility', async () => {
  let granted = false
  const desktop = createNativeDesktop({
    platform: 'darwin', binary: '/fake', timeoutMs: 500,
    spawn: () => fakeHelper({ accessibility: granted, screenRecording: true }).child,
  })
  desktop.status()
  await new Promise(resolve => { setTimeout(resolve, 40) })
  assert.equal(desktop.status().available, false)
  granted = true
  await new Promise(resolve => { setTimeout(resolve, 3100) })
  desktop.status()
  await new Promise(resolve => { setTimeout(resolve, 40) })
  assert.equal(desktop.status().available, true)
  await desktop.dispose()
})

test('stdin errors are ignored', async () => {
  const fake = fakeHelper()
  fake.child.stdin?.on('error', () => {})
  const desktop = createNativeDesktop({ spawn: () => fake.child, platform: 'darwin', binary: '/fake', timeoutMs: 500 })
  await desktop.apps(live())
  fake.child.stdin?.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
  await desktop.apps(live())
  await desktop.dispose()
})

test('the panel is told when a probe changes the permissions, and only then', async () => {
  let changes = 0
  const desktop = createNativeDesktop({ spawn: () => fakeHelper({ screenRecording: false }).child, platform: 'darwin', onChange: () => { changes++ } })
  await desktop.apps(live())
  assert.equal(changes, 1)
  assert.match(desktop.status().detail, /未授予屏幕录制/, 'the panel offers the button for a missing Screen Recording grant too')
  await desktop.apps(live())
  assert.equal(changes, 1)
  await desktop.dispose()
})
