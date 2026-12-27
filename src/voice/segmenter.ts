/**
 * Cut a stream of speech probabilities into sentences.
 *
 * The state machine is `FrameProcessor` from @ricky0123/vad-web. This wrapper adds what continuous listening needs:
 * a maximum sentence length, live pause adjustment, strictly ordered frames, and an optional early look at a pause.
 */
import { FrameProcessor, type FrameProcessorEvent } from '@ricky0123/vad-web/dist/frame-processor'
import type { VadSettings } from '../protocol.ts'
import { SAMPLE_RATE } from './wav.ts'

const SPECULATIVE_MS = 250
const SPECULATIVE_MAX_MS = 15_000
const PRE_SPEECH_PAD_MS = 400

export interface SegmenterEvents {
  /** Enough speech was heard to rule out a click or cough. */
  onSpeechStart(): void
  /** The announced sentence is complete. */
  onSegment(samples: Float32Array): void
  /** The announced sentence turned out to be too short. */
  onDiscard(): void
  /** A 250 ms pause: the sentence so far, for recognition that is applied only after commit. */
  onSpeculative?(samples: Float32Array): void
  /** Speech resumed after a speculative upload. */
  onSpeculativeDrop?(): void
  /** Silence reached silenceMs after a speculative upload. */
  onSpeculativeCommit?(samples: Float32Array): void
}

const concat = (frames: readonly Float32Array[]): Float32Array => {
  const audio = new Float32Array(frames.reduce((sum, frame) => sum + frame.length, 0))
  let at = 0
  for (const frame of frames) { audio.set(frame, at); at += frame.length }
  return audio
}

export class Segmenter {
  private probability = 0
  private announced = false
  private speechMs = 0
  private silenceMs = 0
  private spokenMs = 0
  private speculated = false
  private collecting = false
  private pad: Float32Array[] = []
  private collected: Float32Array[] = []
  private readonly processor: FrameProcessor
  private queue: Promise<void> = Promise.resolve()
  private readonly msPerFrame: number
  private readonly padFrames: number

  constructor(frameSamples: number, private settings: VadSettings, private readonly events: SegmenterEvents, private speculative = true) {
    this.msPerFrame = frameSamples / SAMPLE_RATE * 1000
    this.padFrames = Math.max(1, Math.floor(PRE_SPEECH_PAD_MS / this.msPerFrame))
    this.processor = new FrameProcessor(() => Promise.resolve({ isSpeech: this.probability, notSpeech: 1 - this.probability }), () => {},
      Segmenter.options(settings), this.msPerFrame)
    this.processor.resume()
  }

  private static options(settings: VadSettings): FrameProcessor['options'] {
    return {
      positiveSpeechThreshold: settings.speechThreshold, negativeSpeechThreshold: Math.max(0.05, settings.speechThreshold - 0.15),
      redemptionMs: settings.silenceMs, minSpeechMs: settings.minSpeechMs, preSpeechPadMs: PRE_SPEECH_PAD_MS, submitUserSpeechOnPause: false,
    }
  }

  private negativeThreshold(): number { return Math.max(0.05, this.settings.speechThreshold - 0.15) }

  configure(settings: VadSettings, speculative = this.speculative): void {
    this.settings = settings
    this.speculative = speculative
    this.processor.setOptions(Segmenter.options(settings))
  }

  /** Feed the next frame; frames are processed in call order. */
  push(probability: number, frame: Float32Array): Promise<void> {
    return this.queue = this.queue.then(async () => {
      this.probability = probability
      await this.processor.process(frame, this.handle)
      this.track(probability, frame)
      this.speechMs = this.processor.speaking ? this.speechMs + this.msPerFrame : 0
      if (this.speechMs >= this.settings.maxSegmentMs) this.flush()
    })
  }

  /** End the current sentence now and deliver what was heard. */
  flush(): void {
    this.speechMs = 0
    this.processor.endSegment(this.handle)
  }

  /** Forget the current sentence. */
  reset(): void {
    this.speechMs = 0
    this.dropSpeculation()
    this.clearAudio()
    this.processor.reset()
    if (this.announced) { this.announced = false; this.events.onDiscard() }
  }

  private track(probability: number, frame: Float32Array): void {
    if (this.processor.speaking && !this.collecting) {
      this.collecting = true
      this.collected = [...this.pad]
    }
    if (!this.collecting) {
      this.pad = [...this.pad, frame].slice(-this.padFrames)
      return
    }
    this.collected.push(frame)
    this.spokenMs += this.msPerFrame
    if (probability >= this.negativeThreshold()) {
      if (this.speculated) this.dropSpeculation()
      this.silenceMs = 0
      return
    }
    if (!this.announced) return
    this.silenceMs += this.msPerFrame
    if (!this.speculative || this.speculated || this.events.onSpeculative === undefined) return
    if (this.settings.silenceMs <= SPECULATIVE_MS) return
    if (this.silenceMs < SPECULATIVE_MS || this.spokenMs > SPECULATIVE_MAX_MS) return
    this.speculated = true
    this.events.onSpeculative(concat(this.collected))
  }

  private dropSpeculation(): void {
    if (!this.speculated) return
    this.speculated = false
    this.events.onSpeculativeDrop?.()
  }

  private clearAudio(): void {
    this.pad = []
    this.collected = []
    this.collecting = false
    this.silenceMs = 0
    this.spokenMs = 0
  }

  private readonly handle = (event: FrameProcessorEvent): void => {
    switch (event.msg) {
      case 'SPEECH_REAL_START' as FrameProcessorEvent['msg']:
        this.announced = true
        this.events.onSpeechStart()
        break
      case 'SPEECH_END' as FrameProcessorEvent['msg']:
        this.announced = false
        if (this.speculated) {
          this.speculated = false
          this.events.onSpeculativeCommit?.((event as { audio: Float32Array }).audio)
        } else this.events.onSegment((event as { audio: Float32Array }).audio)
        this.clearAudio()
        break
      case 'VAD_MISFIRE' as FrameProcessorEvent['msg']:
        this.dropSpeculation()
        this.clearAudio()
        if (this.announced) { this.announced = false; this.events.onDiscard() }
        break
    }
  }
}
