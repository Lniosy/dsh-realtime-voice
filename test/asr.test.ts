import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDeepSeekRecognizer } from '../src/voice/asr-deepseek.ts'
import { createRecognizer } from '../src/voice/asr-local.ts'
import { encodeWav } from '../src/voice/wav.ts'

const wav = encodeWav(new Float32Array(1600))
const live = new AbortController().signal
const KEY = ['sk', 'not-a-real-key-000'].join('-')
const options = (answer: () => Promise<Response>) => ({ endpoint: 'https://api.deepseek.com/v1/tools/asr', apiKeyEnv: 'K', timeoutMs: 50, env: { K: KEY }, fetch: answer as unknown as typeof fetch })

test('uploads one multipart WAV file and returns trimmed text', async () => {
  let seen: { url: string; init: RequestInit } | undefined
  const recognizer = createDeepSeekRecognizer({ ...options(() => Promise.resolve(new Response())), fetch: ((url: URL, init: RequestInit) => {
    seen = { url: String(url), init }
    return Promise.resolve(Response.json({ text: ' 打开网页 ', duration_ms: 100 }))
  }) as unknown as typeof fetch })
  assert.equal(await recognizer.transcribe(wav, live), '打开网页')
  assert.equal(seen?.url, 'https://api.deepseek.com/v1/tools/asr')
  const form = await new Response(seen?.init.body as BodyInit, { headers: seen?.init.headers as Record<string, string> }).formData()
  const file = form.get('file') as File
  assert.equal(file.type, 'audio/wav')
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), wav)
})

test('failures are classified and never contain the key', async () => {
  const cases: [() => Promise<Response>, RegExp][] = [
    [() => Promise.resolve(new Response(`bad ${KEY}`, { status: 401 })), /API key/], [() => Promise.resolve(new Response('', { status: 429 })), /429/],
    [() => Promise.resolve(new Response('<html>')), /无效结果/], [() => Promise.reject(new Error(`socket ${KEY}`)), /网络错误/],
  ]
  for (const [answer, pattern] of cases) {
    await assert.rejects(createDeepSeekRecognizer(options(answer)).transcribe(wav, live), (error: Error) => {
      assert.match(error.message, pattern); assert.ok(!error.message.includes(KEY)); return true
    })
  }
})

test('a missing key is an explicit error, not a made-up transcript', async () => {
  const recognizer = createDeepSeekRecognizer({ ...options(() => assert.fail('must not send')), env: {} })
  assert.equal(recognizer.status().available, false)
  await assert.rejects(recognizer.transcribe(wav, live), /未设置环境变量 K/)
})

test('audio is not sent over plain HTTP to other machines', () => {
  assert.throws(() => createDeepSeekRecognizer({ endpoint: 'http://asr.test/', apiKeyEnv: 'K', timeoutMs: 1 }), /https/)
})

const config = { provider: 'auto', endpoint: 'https://api.deepseek.com/v1/tools/asr', apiKeyEnv: 'DSH_VOICE_TEST_UNSET', timeoutMs: 50, mockText: '测试', speculative: true } as const
const host = (phase: string) => ({
  snapshot: () => ({ providers: [{ id: 'sensevoice-local', name: 'SenseVoice', preparation: { phase } }], selection: { mode: 'auto', providerId: 'sensevoice-local', language: 'auto' } }),
  resolve: (request: unknown) => request, transcribe: () => Promise.resolve({ text: '本地结果', audioSeconds: 1, inferenceSeconds: 1 }),
}) as never

test('auto uses the host service when mounted and never bypasses it to the cloud', async () => {
  assert.equal(await createRecognizer(() => host('ready'), config).transcribe(wav, live), '本地结果')
  const loading = createRecognizer(() => host('unprepared'), config)
  assert.equal(loading.status().available, false)
  await assert.rejects(loading.transcribe(wav, live), /本地模型尚未下载/)
  assert.match(createRecognizer(() => undefined, config).status().detail, /DSH_VOICE_TEST_UNSET/)
})

test('the mock is used only when selected', async () => {
  assert.equal(await createRecognizer(() => host('ready'), { ...config, provider: 'mock' }).transcribe(wav, live), '测试')
})
