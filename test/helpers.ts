import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import type { Decision } from '../src/agent/loop.ts'
import { UNKNOWN_ELEMENT, type ElementFacts } from '../src/agent/actions.ts'
import type { VoiceState } from '../src/protocol.ts'

export const facts = (patch: Partial<ElementFacts> = {}): ElementFacts =>
  ({ ...UNKNOWN_ELEMENT, known: true, tag: 'button', name: '展开', url: 'https://a.test/', ...patch })
export const call = (name: string, args: Record<string, unknown> = {}): Decision => ({ text: '', calls: [{ name, arguments: JSON.stringify(args) }] })
export const vad = { silenceMs: 800, minSpeechMs: 250, maxSegmentMs: 30_000, speechThreshold: 0.5 }

export async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`condition not met: ${check}`)
    await new Promise((resolve) => { setTimeout(resolve, 5) })
  }
}
export const texts = (state: VoiceState): string => state.entries.map(entry => `${entry.kind}:${entry.text}:${entry.status ?? ''}`).join('\n')

export async function fixtureServer(): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    const name = req.url === '/second.html' ? 'second.html' : 'page.html'
    void readFile(new URL(`./fixtures/${name}`, import.meta.url)).then((body) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(body) })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) }) }
}
