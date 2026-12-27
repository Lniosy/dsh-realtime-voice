import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { MicEvents } from '../src/client/mic.ts'
import { VoiceClient } from '../src/client/store.ts'

test('a failed speculative upload stays silent, and a full sentence sends x-pause-ms', async () => {
  Object.assign(globalThis, {
    localStorage: { getItem: () => null, setItem: () => {} },
    EventSource: class { onmessage: unknown; onerror: unknown; readyState = 1; close() {} },
  })
  const posts: { path: string; headers: Record<string, string> }[] = []
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const path = String(url)
    const headers = (init?.headers ?? {}) as Record<string, string>
    posts.push({ path, headers })
    if (headers['x-speculate-id']) return { ok: false, status: 500, json: async () => ({ error: 'asr down' }) }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }) as typeof fetch

  let mic: MicEvents | undefined
  const client = new VoiceClient(async (_settings, events) => {
    mic = events
    return { configure() {}, close: async () => {} }
  })
  client.connect()
  await client.startMic()
  assert.ok(mic)
  mic.onSpeculative?.(new Uint8Array(8) as Uint8Array<ArrayBuffer>)
  await new Promise(resolve => { setTimeout(resolve, 20) })
  assert.equal(client.getSnapshot().error, null)
  mic.onSpeculativeCommit?.(new Uint8Array(8) as Uint8Array<ArrayBuffer>)
  await new Promise(resolve => { setTimeout(resolve, 20) })
  const full = posts.find(post => post.path.endsWith('/api/audio') && !post.headers['x-speculate-id'])
  assert.ok(full?.headers['x-pause-ms'])
  mic.onSentence(new Uint8Array(8) as Uint8Array<ArrayBuffer>)
  await new Promise(resolve => { setTimeout(resolve, 20) })
  const sentence = posts.filter(post => post.path.endsWith('/api/audio') && !post.headers['x-speculate-id']).at(-1)
  assert.equal(sentence?.headers['x-pause-ms'], '500')
  await client.dispose()
})
