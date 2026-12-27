import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { DecideRequest, Decision } from '../src/agent/loop.ts'
import type { BrowserBackend } from '../src/browser/types.ts'
import { VoiceController } from '../src/controller.ts'
import type { Capability } from '../src/protocol.ts'
import { sleep } from '../src/util.ts'
import { call, texts, until, vad } from './helpers.ts'

const yes: Capability = { available: true, detail: 'ok' }
const no: Capability = { available: false, detail: 'missing backend' }
const wav = (text: string, delay = 0): Uint8Array => Buffer.from(JSON.stringify({ text, delay }))

class FakeBrowser implements BrowserBackend {
  readonly performed: string[] = []
  constructor(readonly id: 'chromium' | 'ego') {}
  probe() { return Promise.resolve(yes) }
  begin() {}
  snapshot() { return Promise.resolve('page') }
  inspect() { return Promise.resolve(undefined) }
  perform(action: { type: string }) { this.performed.push(action.type); return Promise.resolve() }
  dispose() { return Promise.resolve() }
}

function setup(t: TestContext, decide: (request: DecideRequest) => Promise<Decision>, transcribe?: (bytes: Uint8Array, signal: AbortSignal) => Promise<string>) {
  const aborted: boolean[] = []
  const controller = new VoiceController({
    config: { target: 'auto', access: 'full', vad, loop: { maxSteps: 5, maxSnapshotChars: 1000 },
      confirm: { browser: 'risky', desktop: 'risky', byVoice: false, timeoutMs: 2000 },
      asr: { provider: 'mock', endpoint: '', apiKeyEnv: '', timeoutMs: 1, mockText: '', speculative: true } },
    recognizer: { status: () => yes, transcribe: transcribe ?? (async (bytes, signal) => {
      const { text, delay } = JSON.parse(Buffer.from(bytes).toString()) as { text: string; delay: number }
      try { await sleep(delay, signal) } catch (error) { aborted.push(signal.aborted); throw error }
      aborted.push(signal.aborted)
      return text
    }) },
    browsers: { chromium: new FakeBrowser('chromium'), ego: new FakeBrowser('ego') },
    desktop: { status: () => no, sessions: () => [], run: async () => '' },
    decide: (request) => decide(request),
  })
  controller.subscribe(() => {})
  t.after(() => controller.dispose())
  return { controller, aborted }
}

test('a dropped speculation never acts and is not aborted', async (t) => {
  const signals: AbortSignal[] = []
  const { controller } = setup(t, async () => call('back'), async (_bytes, signal) => {
    signals.push(signal)
    await sleep(80, AbortSignal.timeout(1000))
    return '后退'
  })
  controller.speculate('s1', wav('后退', 80))
  controller.dropSpeculative('s1')
  await sleep(120, AbortSignal.timeout(1000))
  assert.equal(signals[0]?.aborted, false)
  assert.equal(controller.state().phase, 'idle')
  assert.doesNotMatch(texts(controller.state()), /utterance:后退/)
})

test('commit applies speculative text and a missing speculation asks for the full audio', async (t) => {
  const { controller } = setup(t, async (request) => request.prompt.includes('Steps so far') ? call('done', { message: 'ok' }) : call('back'))
  controller.speculate('s1', wav('后退'))
  assert.equal(await controller.commitSpeculative('s1'), false)
  await until(() => controller.state().phase === 'idle')
  assert.match(texts(controller.state()), /utterance:后退/)
  assert.equal(await controller.commitSpeculative('missing'), true)
})

test('stop works during speculation and discards the result', async (t) => {
  const { controller } = setup(t, async () => call('back'), async (_bytes, signal) => {
    await sleep(200, signal)
    return '后退'
  })
  controller.speechStart()
  controller.speculate('s1', wav('后退', 200))
  controller.stop()
  await controller.commitSpeculative('s1')
  await sleep(40, AbortSignal.timeout(1000))
  assert.doesNotMatch(texts(controller.state()), /utterance:后退/)
})

test('speculative text may stop before commit, and nothing else runs early', async (t) => {
  let decisions = 0
  const { controller } = setup(t, async () => { decisions++; return call('back') })
  controller.command('go')
  await until(() => decisions >= 1)
  controller.speculate('halt', wav('停'))
  await until(() => /utterance:停/.test(texts(controller.state())))
  const afterStop = decisions
  controller.speculate('later', wav('后退'))
  await sleep(40, AbortSignal.timeout(1000))
  assert.equal(decisions, afterStop)
  assert.doesNotMatch(texts(controller.state()), /utterance:后退/)
})

test('a failed speculation falls back to the full upload', async (t) => {
  let calls = 0
  const { controller } = setup(t, async (request) => request.prompt.includes('Current instruction') && !request.prompt.includes('1. ') ? call('back') : call('done', { message: 'ok' }),
    async (bytes) => {
      if (++calls === 1) throw new Error('asr down')
      return (JSON.parse(Buffer.from(bytes).toString()) as { text: string }).text
    })
  controller.speculate('s1', wav('后退'))
  assert.equal(await controller.commitSpeculative('s1'), true)
  await controller.submitAudio(wav('后退'))
  await until(() => controller.state().phase === 'idle')
  assert.match(texts(controller.state()), /utterance:后退/)
})
