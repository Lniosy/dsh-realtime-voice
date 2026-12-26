/**
 * Cut a stream of speech probabilities into sentences.
 *
 * The state machine is `FrameProcessor` from @ricky0123/vad-web. This wrapper adds what continuous listening needs:
 * a maximum sentence length, live pause adjustment, and strictly ordered frames.
 */
import { FrameProcessor, type FrameProcessorEvent } from '@ricky0123/vad-web/dist/frame-processor'
import type { VadSettings } from '../protocol.ts'
import { SAMPLE_RATE } from './wav.ts'

export interface SegmenterEvents {
  /** Enough speech was heard to rule out a click or cough. */
  onSpeechStart(): void
  /** The announced sentence is complete. */
  onSegment(samples: Float32Array): void
  /** The announced sentence turned out to be too short. */
  onDiscard(): void
}

export class Segmenter {
  private probability = 0
  private announced = false
  private speechMs = 0
  private readonly processor: FrameProcessor
  private queue: Promise<void> = Promise.resolve()
  private readonly msPerFrame: number

  constructor(frameSamples: number, private settings: VadSettings, private readonly events: SegmenterEvents) {
    this.msPerFrame = frameSamples / SAMPLE_RATE * 1000
    this.processor = new FrameProcessor(() => Promise.resolve({ isSpeech: this.probability, notSpeech: 1 - this.probability }), () => {},
      Segmenter.options(settings), this.msPerFrame)
    this.processor.resume()
  }

  private static options(settings: VadSettings): FrameProcessor['options'] {
    return {
      positiveSpeechThreshold: settings.speechThreshold, negativeSpeechThreshold: Math.max(0.05, settings.speechThreshold - 0.15),
      redemptionMs: settings.silenceMs, minSpeechMs: settings.minSpeechMs, preSpeechPadMs: 400, submitUserSpeechOnPause: false,
    }
  }

  configure(settings: VadSettings): void {
    this.settings = settings
    this.processor.setOptions(Segmenter.options(settings))
  }

  /** Feed the next frame; frames are processed in call order. */
  push(probability: number, frame: Float32Array): Promise<void> {
    return this.queue = this.queue.then(async () => {
      this.probability = probability
      await this.processor.process(frame, this.handle)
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
    this.processor.reset()
    if (this.announced) { this.announced = false; this.events.onDiscard() }
  }

  private readonly handle = (event: FrameProcessorEvent): void => {
    switch (event.msg) {
      case 'SPEECH_REAL_START' as FrameProcessorEvent['msg']:
        this.announced = true
        this.events.onSpeechStart()
        break
      case 'SPEECH_END' as FrameProcessorEvent['msg']:
        this.announced = false
        this.events.onSegment((event as { audio: Float32Array }).audio)
        break
      case 'VAD_MISFIRE' as FrameProcessorEvent['msg']:
        if (this.announced) { this.announced = false; this.events.onDiscard() }
        break
    }
  }
}
