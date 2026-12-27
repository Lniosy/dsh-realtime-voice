/** HTTP routes for the panel. DSH authenticates every request and checks its origin before a handler runs. */
import { createReadStream } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { VoiceController } from './controller.ts'
import { ACCESS, BASE_PATH, TARGETS, type Access, type Target } from './protocol.ts'
import { errorText } from './util.ts'
import { wavSeconds } from './voice/wav.ts'

const MAX_AUDIO_BYTES = 4 * 1024 * 1024
const MAX_JSON_BYTES = 16 * 1024

/** Fixed list: the route never maps a request path onto the file system. */
const ASSETS: Readonly<Record<string, string>> = {
  'silero_vad_v5.onnx': 'application/octet-stream',
  'vad.worklet.bundle.min.js': 'text/javascript; charset=utf-8',
  'ort-wasm-simd-threaded.mjs': 'text/javascript; charset=utf-8',
  'ort-wasm-simd-threaded.wasm': 'application/wasm',
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** Requiring an exact content type also forces a CORS preflight on any cross-origin caller. */
async function readBody(req: IncomingMessage, type: string, limit: number): Promise<Buffer> {
  if (req.method !== 'POST') throw new HttpError(405, 'POST required')
  if ((req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() !== type) throw new HttpError(415, `${type} required`)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > limit) throw new HttpError(413, 'Request is too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readBody(req, 'application/json', MAX_JSON_BYTES)
  let value: unknown
  try { value = JSON.parse(body.toString('utf8')) } catch { throw new HttpError(400, 'Invalid JSON') }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400, 'A JSON object is required')
  return value as Record<string, unknown>
}

export function registerRoutes(ctx: Context, controller: VoiceController): void {
  const streams = new Set<ServerResponse>()
  const route = (path: string, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void): void => {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact', path: `${BASE_PATH}${path}`,
      handler: async (req, res) => {
        try { await handler(req, res) } catch (error) {
          if (res.headersSent) { res.destroy(); return }
          json(res, error instanceof HttpError ? error.status : 500, { error: errorText(error) })
        }
      },
    }), `${BASE_PATH}${path}`)
  }

  for (const [name, type] of Object.entries(ASSETS)) {
    route(`/assets/${name}`, async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'GET required')
      res.writeHead(200, { 'content-type': type, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' })
      if (req.method === 'HEAD') { res.end(); return }
      await pipeline(createReadStream(fileURLToPath(new URL(`./assets/${name}`, import.meta.url))), res)
    })
  }

  route('/api/events', (req, res) => {
    if (req.method !== 'GET') throw new HttpError(405, 'GET required')
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' })
    streams.add(res)
    const unsubscribe = controller.subscribe((state) => { res.write(`data: ${JSON.stringify(state)}\n\n`) })
    const heartbeat = setInterval(() => { res.write(': ping\n\n') }, 15_000)
    res.on('close', () => { clearInterval(heartbeat); streams.delete(res); unsubscribe() })
  })
  ctx.effect(() => () => { for (const stream of streams) stream.end() }, 'realtime-voice: event streams')

  route('/api/audio', async (req, res) => {
    const wav = await readBody(req, 'audio/wav', MAX_AUDIO_BYTES)
    try { wavSeconds(wav) } catch (error) { throw new HttpError(400, errorText(error)) }
    const speculate = req.headers['x-speculate-id']
    const pause = Number(req.headers['x-pause-ms'] ?? 0)
    if (typeof speculate === 'string' && speculate !== '') controller.speculate(speculate, wav)
    else void controller.submitAudio(wav, Number.isFinite(pause) ? pause : 0)
    json(res, 202, { ok: true })
  })
  route('/api/speech', async (req, res) => {
    const body = await readJson(req)
    const { event } = body
    if (event === 'start') controller.speechStart()
    else if (event === 'discard') controller.speechDiscard()
    else if (event === 'drop') {
      if (typeof body.id !== 'string' || body.id === '') throw new HttpError(400, 'id is required')
      controller.dropSpeculative(body.id)
    } else if (event === 'commit') {
      if (typeof body.id !== 'string' || body.id === '') throw new HttpError(400, 'id is required')
      const pauseMs = typeof body.pauseMs === 'number' && Number.isFinite(body.pauseMs) ? body.pauseMs : 0
      const fallback = controller.commitSpeculative(body.id, pauseMs)
      json(res, 200, { ok: true, fallback })
      return
    } else throw new HttpError(400, 'Unknown speech event')
    json(res, 200, { ok: true })
  })
  route('/api/text', async (req, res) => {
    const { text } = await readJson(req)
    if (typeof text !== 'string' || text.trim() === '') throw new HttpError(400, 'Text is required')
    controller.command(text)
    json(res, 202, { ok: true })
  })
  route('/api/stop', async (req, res) => { await readJson(req); controller.stop(); json(res, 200, { ok: true }) })
  route('/api/fast-permissions', async (req, res) => {
    await readJson(req)
    await controller.requestFastPermissions()
    json(res, 200, { ok: true, fast: controller.state().capabilities.fast })
  })
  route('/api/confirm', async (req, res) => {
    const { id, answer } = await readJson(req)
    if (typeof id !== 'string' || (typeof answer !== 'boolean' && typeof answer !== 'string')) throw new HttpError(400, 'id and answer are required')
    if (!controller.answer(id, answer)) throw new HttpError(409, 'This confirmation is no longer open')
    json(res, 200, { ok: true })
  })
  route('/api/settings', async (req, res) => {
    const { target, access, sessionId } = await readJson(req)
    if (target !== undefined && !TARGETS.includes(target as Target)) throw new HttpError(400, 'Unknown target')
    if (access !== undefined && !ACCESS.includes(access as Access)) throw new HttpError(400, 'Unknown access mode')
    if (sessionId !== undefined && sessionId !== null && typeof sessionId !== 'string') throw new HttpError(400, 'Invalid session')
    controller.configure({ ...target === undefined ? {} : { target: target as Target }, ...access === undefined ? {} : { access: access as Access }, ...sessionId === undefined ? {} : { sessionId } })
    await controller.refresh()
    json(res, 200, { ok: true })
  })
}
