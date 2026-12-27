/** Long-lived native helper that observes the front window and performs one action. */
import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { VoiceError } from '../util.ts'
import type { FastDesktop, FastView, InstalledApp } from './fast-types.ts'

export interface NativeChild {
  readonly stdin: NodeJS.WritableStream | null
  readonly stdout: NodeJS.ReadableStream | null
  kill(signal?: NodeJS.Signals | number): boolean
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  on(event: 'error', listener: (error: Error) => void): this
}

export interface NativeDesktopOptions {
  readonly binary?: string
  readonly timeoutMs?: number
  readonly platform?: NodeJS.Platform
  readonly spawn?: (binary: string) => NativeChild
}

interface HelperError { readonly code: string; readonly message: string }
interface Pending {
  readonly action: boolean
  written: boolean
  settled: boolean
  resolve(value: unknown): void
  reject(error: unknown): void
}

const DEFAULT_TIMEOUT_MS = 4000

const defaultBinary = (): string => {
  const here = dirname(fileURLToPath(import.meta.url))
  const beside = join(here, 'voice-helper')
  return existsSync(beside) ? beside : join(here, '..', '..', 'lib', 'voice-helper')
}

const unavailable = (detail: string): { available: boolean; detail: string } => ({ available: false, detail })

const stdinOpen = (stdin: NodeJS.WritableStream | null): stdin is NodeJS.WritableStream =>
  stdin !== null && !('destroyed' in stdin && (stdin as { destroyed?: boolean }).destroyed === true)

export function createNativeDesktop(options: NativeDesktopOptions = {}): FastDesktop {
  const platform = options.platform ?? process.platform
  const binary = options.binary ?? defaultBinary()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const spawn = options.spawn ?? ((path: string) => nodeSpawn(path, [], { stdio: ['pipe', 'pipe', 'pipe'] }))

  let child: NativeChild | undefined
  let buffer = ''
  let nextId = 1
  let disposed = false
  let starting: Promise<void> | undefined
  let permission: { accessibility: boolean; screenRecording: boolean } | undefined
  const pending = new Map<number, Pending>()

  const detailNow = (): { available: boolean; detail: string } => {
    if (platform !== 'darwin') return unavailable('快速桌面仅支持 macOS / the fast desktop path supports macOS only')
    if (!options.spawn && !existsSync(binary)) return unavailable('未找到本地桌面助手 / the native desktop helper is missing')
    if (permission && !permission.accessibility) {
      return unavailable('未授予辅助功能权限 / Accessibility permission is not granted')
    }
    if (permission && !permission.screenRecording) {
      return { available: true, detail: '本地桌面助手可用，但未授予屏幕录制权限，文字识别可能不可用 / helper ready, Screen Recording is not granted so OCR may be unavailable' }
    }
    return { available: true, detail: permission ? '本地桌面助手可用 / native desktop helper is ready' : '本地桌面助手已找到 / native desktop helper is present' }
  }

  const failPending = (crash: boolean, message: string): void => {
    for (const item of pending.values()) {
      if (item.settled) continue
      item.settled = true
      if (item.action && item.written) item.reject(new VoiceError('ACTION_UNKNOWN', message))
      else item.reject(new VoiceError(crash ? 'HELPER_CRASH' : 'NOT_ACTED', message))
    }
    pending.clear()
  }

  const dropChild = (): void => {
    child = undefined
    buffer = ''
    starting = undefined
  }

  const onLine = (line: string): void => {
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { return }
    if (typeof parsed !== 'object' || parsed === null) return
    const message = parsed as { id?: unknown; result?: unknown; error?: HelperError }
    if (typeof message.id !== 'number') return
    const item = pending.get(message.id)
    if (!item || item.settled) return
    item.settled = true
    pending.delete(message.id)
    if (message.error) {
      const code = typeof message.error.code === 'string' ? message.error.code : 'HELPER_FAILED'
      const text = typeof message.error.message === 'string' ? message.error.message : 'helper error'
      item.reject(new VoiceError(code, text))
      return
    }
    item.resolve(message.result)
  }

  const attach = (proc: NativeChild): void => {
    proc.stdout?.on('data', (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (;;) {
        const cut = buffer.indexOf('\n')
        if (cut < 0) break
        const line = buffer.slice(0, cut).trim()
        buffer = buffer.slice(cut + 1)
        if (line !== '') onLine(line)
      }
    })
    proc.on('error', (error) => {
      failPending(true, error.message)
      dropChild()
    })
    proc.on('exit', () => {
      failPending(true, '本地桌面助手已退出 / the native helper exited')
      dropChild()
    })
  }

  const ensure = async (): Promise<NativeChild> => {
    if (disposed) throw new VoiceError('DISPOSED', 'The native desktop helper was disposed', true)
    if (platform !== 'darwin') throw new VoiceError('NOT_ACTED', detailNow().detail)
    if (!options.spawn && !existsSync(binary)) throw new VoiceError('NOT_ACTED', detailNow().detail)
    if (child) return child
    if (!starting) {
      starting = (async () => {
        const proc = spawn(binary)
        child = proc
        attach(proc)
        if (!proc.stdin || !proc.stdout) throw new VoiceError('NOT_ACTED', '无法启动本地桌面助手 / cannot start the native helper')
      })()
    }
    try { await starting } catch (error) {
      dropChild()
      throw error instanceof VoiceError ? error : new VoiceError('NOT_ACTED', error instanceof Error ? error.message : String(error))
    }
    if (!child) throw new VoiceError('HELPER_CRASH', '本地桌面助手已退出 / the native helper exited')
    return child
  }

  const write = (proc: NativeChild, payload: object): boolean => {
    if (!stdinOpen(proc.stdin)) return false
    proc.stdin.write(`${JSON.stringify(payload)}\n`)
    return true
  }

  const request = async (method: string, params: object, signal: AbortSignal, action: boolean): Promise<unknown> => {
    if (signal.aborted) {
      throw action ? new VoiceError('NOT_ACTED', '操作已取消，尚未执行 / cancelled before the action was sent') : signal.reason
    }
    const proc = await ensure()
    if (signal.aborted) {
      throw action ? new VoiceError('NOT_ACTED', '操作已取消，尚未执行 / cancelled before the action was sent') : signal.reason
    }
    const id = nextId++
    let timer: NodeJS.Timeout | undefined
    let onAbort: (() => void) | undefined
    const work = new Promise<unknown>((resolve, reject) => {
      const item: Pending = { action, written: false, settled: false, resolve, reject }
      pending.set(id, item)
      const finish = (error: unknown): void => {
        if (item.settled) return
        item.settled = true
        pending.delete(id)
        reject(error)
      }
      onAbort = () => {
        write(proc, { id: nextId++, method: 'cancel', params: { id } })
        if (!item.written) finish(action ? new VoiceError('NOT_ACTED', '操作已取消，尚未执行 / cancelled before the action was sent') : signal.reason)
        else if (action) finish(new VoiceError('ACTION_UNKNOWN', '操作已取消，结果未知 / cancelled after the action was sent'))
        else finish(signal.reason)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        finish(action && item.written
          ? new VoiceError('ACTION_UNKNOWN', '本地桌面助手超时，结果未知 / helper timed out, outcome unknown')
          : new VoiceError('TIMEOUT', '本地桌面助手超时 / helper timed out'))
        write(proc, { id: nextId++, method: 'cancel', params: { id } })
      }, timeoutMs)
      // Mark written before the pipe emits, so a synchronous crash still counts as an in-flight action.
      item.written = true
      if (!write(proc, { id, method, params })) {
        item.written = false
        finish(new VoiceError('NOT_ACTED', '无法写入本地桌面助手 / cannot write to the native helper'))
      }
    })
    try { return await work }
    finally {
      clearTimeout(timer)
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  const probe = async (signal: AbortSignal, needAX: boolean): Promise<void> => {
    const result = await request('status', {}, signal, false) as { accessibility?: unknown; screenRecording?: unknown }
    permission = { accessibility: result.accessibility === true, screenRecording: result.screenRecording === true }
    if (needAX && !permission.accessibility) throw new VoiceError('NOT_ACTED', '未授予辅助功能权限 / Accessibility permission is not granted')
  }

  const viewOf = (value: unknown): FastView => {
    const view = value as FastView
    if (!view || typeof view.id !== 'string' || !Array.isArray(view.elements)) throw new VoiceError('HELPER_FAILED', 'observe returned an invalid view')
    return view
  }

  return {
    status: () => detailNow(),
    async apps(signal) {
      await probe(signal, false)
      const result = await request('apps', {}, signal, false)
      return Array.isArray(result) ? result as InstalledApp[] : []
    },
    async open(bundleId, signal) {
      if (signal.aborted) throw new VoiceError('NOT_ACTED', '操作已取消，尚未执行 / cancelled before the action was sent')
      await probe(signal, false)
      await request('open', { bundleId }, signal, true)
    },
    async observe(signal) {
      await probe(signal, true)
      return viewOf(await request('observe', {}, signal, false))
    },
    async click(viewId, elementId, clickOptions, signal) {
      if (signal.aborted) throw new VoiceError('NOT_ACTED', '操作已取消，尚未执行 / cancelled before the action was sent')
      await probe(signal, true)
      await request('click', { viewId, elementId, double: clickOptions.double === true, right: clickOptions.right === true }, signal, true)
    },
    async type(viewId, elementId, text, enter, signal) {
      if (signal.aborted) throw new VoiceError('NOT_ACTED', '操作已取消，尚未执行 / cancelled before the action was sent')
      await probe(signal, true)
      await request('type', { viewId, elementId: elementId ?? null, text, enter }, signal, true)
    },
    async key(viewId, combo, signal) {
      if (signal.aborted) throw new VoiceError('NOT_ACTED', '操作已取消，尚未执行 / cancelled before the action was sent')
      await probe(signal, true)
      await request('key', { viewId, combo }, signal, true)
    },
    async scroll(viewId, lines, signal) {
      if (signal.aborted) throw new VoiceError('NOT_ACTED', '操作已取消，尚未执行 / cancelled before the action was sent')
      await probe(signal, true)
      await request('scroll', { viewId, lines }, signal, true)
    },
    async dispose() {
      disposed = true
      const proc = child
      failPending(false, 'The native desktop helper was disposed')
      dropChild()
      if (!proc) return
      try { proc.stdin?.end() } catch { /* The helper may already have closed stdin. */ }
      await new Promise<void>((resolve) => {
        let done = false
        const finish = (): void => { if (!done) { done = true; resolve() } }
        proc.on('exit', finish)
        setTimeout(() => { try { proc.kill('SIGTERM') } catch { /* already gone */ } }, 50)
        setTimeout(finish, 400)
      })
    },
  }
}
