/** Always-on microphone: Silero VAD in the page, sentences out as WAV. A 250 ms pause may upload the sentence early. */
import { MicVAD } from '@ricky0123/vad-web'
import { BASE_PATH, type VadSettings } from '../protocol.ts'
import { Segmenter } from '../voice/segmenter.ts'
import { encodeWav } from '../voice/wav.ts'

const FRAME_SAMPLES = 512
const AUDIO: MediaTrackConstraints = { channelCount: 1, echoCancellation: true, autoGainControl: true, noiseSuppression: true }

export interface MicEvents {
  onSpeechStart(): void
  onDiscard(): void
  onSentence(wav: Uint8Array<ArrayBuffer>): void
  onSpeculative?(wav: Uint8Array<ArrayBuffer>): void
  onSpeculativeDrop?(): void
  onSpeculativeCommit?(wav: Uint8Array<ArrayBuffer>): void
  onLevel(probability: number): void
  /** The device disappeared or the system revoked access. */
  onEnded(): void
}

export interface Microphone {
  configure(settings: VadSettings): void
  close(): Promise<void>
}

export async function openMicrophone(settings: VadSettings, events: MicEvents, signal: AbortSignal, speculative = true): Promise<Microphone> {
  const devices = (navigator as Partial<Navigator>).mediaDevices
  if (!devices) throw new DOMException('Microphone access needs HTTPS or localhost', 'SecurityError')
  const stream = await devices.getUserMedia({ audio: AUDIO, video: false })
  const release = (): void => { for (const track of stream.getTracks()) track.stop() }
  let vad: MicVAD | undefined
  try {
    signal.throwIfAborted()
    let live = true
    const segmenter = new Segmenter(FRAME_SAMPLES, settings, {
      onSpeechStart: () => { if (live) events.onSpeechStart() },
      onDiscard: () => { if (live) events.onDiscard() },
      onSegment: (samples) => { if (live) events.onSentence(encodeWav(samples)) },
      onSpeculative: (samples) => { if (live) events.onSpeculative?.(encodeWav(samples)) },
      onSpeculativeDrop: () => { if (live) events.onSpeculativeDrop?.() },
      onSpeculativeCommit: (samples) => { if (live) events.onSpeculativeCommit?.(encodeWav(samples)) },
    }, speculative)
    const base = new URL(`${BASE_PATH}/assets/`, document.baseURI).href
    vad = await MicVAD.new({
      model: 'v5', baseAssetPath: base, onnxWASMBasePath: base, startOnLoad: false,
      // One thread avoids SharedArrayBuffer, which needs cross-origin isolation that DSH pages do not have.
      ortConfig: (ort) => { ort.env.logLevel = 'error'; ort.env.wasm.numThreads = 1 },
      getStream: () => Promise.resolve(stream), resumeStream: () => Promise.resolve(stream),
      pauseStream: () => { release(); return Promise.resolve() },
      onFrameProcessed: ({ isSpeech }, frame) => { if (live) { events.onLevel(isSpeech); void segmenter.push(isSpeech, frame) } },
    })
    signal.throwIfAborted()
    await vad.start()
    signal.throwIfAborted()
    for (const track of stream.getTracks()) track.addEventListener('ended', () => { if (live) events.onEnded() })
    const opened = vad
    return {
      configure: (next) => { segmenter.configure(next, speculative) },
      async close() {
        if (!live) return
        live = false
        release()
        await opened.destroy()
      },
    }
  } catch (error) {
    release()
    // destroy() requires a started instance; an unstarted one holds only the model.
    if (vad?.listening) await vad.destroy().catch(() => {})
    throw error
  }
}
