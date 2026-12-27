import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Segmenter } from '../src/voice/segmenter.ts'
import { encodeWav, wavSeconds } from '../src/voice/wav.ts'
import { vad } from './helpers.ts'

const FRAME = 512 // 32 ms
function setup(settings = vad) {
  const log: string[] = []
  const segments: Float32Array[] = []
  const segmenter = new Segmenter(FRAME, settings, {
    onSpeechStart: () => log.push('start'), onDiscard: () => log.push('discard'),
    onSegment: (samples) => { log.push('segment'); segments.push(samples) },
  })
  const feed = async (probability: number, ms: number): Promise<void> => {
    for (let i = 0; i < Math.round(ms / 32); i++) await segmenter.push(probability, new Float32Array(FRAME).fill(probability))
  }
  return { log, segments, segmenter, feed }
}

test('a pause longer than silenceMs ends one sentence, with padding before the speech', async () => {
  const { log, segments, feed } = setup()
  await feed(0, 1000); await feed(0.9, 1000); await feed(0, 700)
  assert.deepEqual(log, ['start'])
  await feed(0, 200)
  assert.deepEqual(log, ['start', 'segment'])
  const seconds = (segments[0]?.length ?? 0) / 16000
  assert.ok(seconds > 2 && seconds < 2.4, `${seconds}`)
})

test('a short pause does not split a sentence; two long pauses give two', async () => {
  const { log, feed } = setup()
  await feed(0.9, 600); await feed(0, 400); await feed(0.9, 600); await feed(0, 1000)
  assert.deepEqual(log, ['start', 'segment'])
  await feed(0.9, 600); await feed(0, 1000)
  assert.deepEqual(log, ['start', 'segment', 'start', 'segment'])
})

test('clicks shorter than minSpeechMs produce nothing', async () => {
  const { log, feed } = setup()
  await feed(0.9, 100); await feed(0, 1500)
  assert.deepEqual(log, [])
})

test('silenceMs can be changed while listening', async () => {
  const { log, segmenter, feed } = setup()
  segmenter.configure({ ...vad, silenceMs: 300 })
  await feed(0.9, 600); await feed(0, 350)
  assert.deepEqual(log, ['start', 'segment'])
})

test('endless speech is cut at maxSegmentMs without losing frames', async () => {
  const { log, segments, feed } = setup({ ...vad, maxSegmentMs: 5000 })
  await feed(0.9, 12_000); await feed(0, 1000)
  assert.deepEqual(log, ['start', 'segment', 'start', 'segment', 'start', 'segment'])
  const speech = segments.reduce((sum, part) => sum + part.filter(v => v > 0.5).length, 0)
  assert.equal(speech, 12_000 / 32 * FRAME)
})

test('reset reports an announced sentence as discarded', async () => {
  const { log, segmenter, feed } = setup()
  await feed(0.9, 600); segmenter.reset()
  assert.deepEqual(log, ['start', 'discard'])
})

test('a 250 ms pause speculates, speech resumes drops, and silenceMs commits', async () => {
  const log: string[] = []
  const segmenter = new Segmenter(FRAME, { ...vad, silenceMs: 500 }, {
    onSpeechStart: () => log.push('start'), onDiscard: () => log.push('discard'),
    onSegment: () => log.push('segment'), onSpeculative: () => log.push('spec'),
    onSpeculativeDrop: () => log.push('drop'), onSpeculativeCommit: () => log.push('commit'),
  })
  const feed = async (probability: number, ms: number): Promise<void> => {
    for (let i = 0; i < Math.round(ms / 32); i++) await segmenter.push(probability, new Float32Array(FRAME).fill(probability))
  }
  await feed(0.9, 600); await feed(0, 260)
  assert.deepEqual(log, ['start', 'spec'])
  await feed(0.9, 400); await feed(0, 260)
  assert.deepEqual(log, ['start', 'spec', 'drop', 'spec'])
  await feed(0, 300)
  assert.deepEqual(log, ['start', 'spec', 'drop', 'spec', 'commit'])
})

test('speculative samples are a prefix of the committed segment, even with interleaved low frames', async () => {
  let speculative: Float32Array | undefined
  let committed: Float32Array | undefined
  const segmenter = new Segmenter(FRAME, { ...vad, silenceMs: 500, minSpeechMs: 250 }, {
    onSpeechStart: () => {}, onDiscard: () => {}, onSegment: () => {},
    onSpeculative: (samples) => { speculative = samples },
    onSpeculativeCommit: (samples) => { committed = samples },
  })
  const feed = async (probability: number, ms: number): Promise<void> => {
    for (let i = 0; i < Math.round(ms / 32); i++) await segmenter.push(probability, new Float32Array(FRAME).fill(probability))
  }
  await feed(0, 200)
  for (let i = 0; i < 8; i++) { await feed(0.9, 32); await feed(0.4, 32) }
  await feed(0.9, 200)
  await feed(0, 260)
  assert.ok(speculative && speculative.length > 0)
  await feed(0, 300)
  assert.ok(committed && committed.length >= (speculative?.length ?? 0))
  assert.deepEqual(committed?.subarray(0, speculative?.length ?? 0), speculative)
})

test('a quiet trailing word above the negative threshold drops speculation and stays in the commit', async () => {
  const log: string[] = []
  let committed: Float32Array | undefined
  const segmenter = new Segmenter(FRAME, { ...vad, silenceMs: 500 }, {
    onSpeechStart: () => log.push('start'), onDiscard: () => log.push('discard'),
    onSegment: () => log.push('segment'), onSpeculative: () => log.push('spec'),
    onSpeculativeDrop: () => log.push('drop'), onSpeculativeCommit: (samples) => { log.push('commit'); committed = samples },
  })
  const feed = async (probability: number, ms: number): Promise<void> => {
    for (let i = 0; i < Math.round(ms / 32); i++) await segmenter.push(probability, new Float32Array(FRAME).fill(probability))
  }
  await feed(0.9, 600); await feed(0, 260)
  assert.deepEqual(log, ['start', 'spec'])
  await feed(0.4, 96)
  assert.deepEqual(log, ['start', 'spec', 'drop'])
  await feed(0.9, 200); await feed(0, 260)
  assert.deepEqual(log, ['start', 'spec', 'drop', 'spec'])
  await feed(0, 300)
  assert.deepEqual(log, ['start', 'spec', 'drop', 'spec', 'commit'])
  assert.ok((committed?.filter(value => Math.abs(value - 0.4) < 1e-6).length ?? 0) > 0)
})

test('sentences longer than 15 s are not speculated', async () => {
  const log: string[] = []
  const segmenter = new Segmenter(FRAME, { ...vad, silenceMs: 500, maxSegmentMs: 30_000 }, {
    onSpeechStart: () => log.push('start'), onDiscard: () => log.push('discard'),
    onSegment: () => log.push('segment'), onSpeculative: () => log.push('spec'),
    onSpeculativeCommit: () => log.push('commit'),
  })
  const feed = async (probability: number, ms: number): Promise<void> => {
    for (let i = 0; i < Math.round(ms / 32); i++) await segmenter.push(probability, new Float32Array(FRAME).fill(probability))
  }
  await feed(0.9, 15_200); await feed(0, 260)
  assert.deepEqual(log, ['start'])
  await feed(0, 300)
  assert.deepEqual(log, ['start', 'segment'])
})

test('WAV round trip and rejection of other bytes', () => {
  const wav = encodeWav(new Float32Array(16_000).fill(2))
  assert.equal(wavSeconds(wav), 1)
  assert.equal(new DataView(wav.buffer).getInt16(44, true), 32767)
  assert.throws(() => wavSeconds(new Uint8Array(100)))
  assert.throws(() => wavSeconds(wav.subarray(0, 1000)))
  const stereo = wav.slice(); stereo[22] = 2
  assert.throws(() => wavSeconds(stereo))
})
