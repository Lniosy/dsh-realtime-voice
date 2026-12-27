/** Plugin configuration, validated by the host when the plugin loads. */
import Schema from '@deepseek-ai/schemastery'
import type { Access, Target } from './protocol.ts'

export interface Config {
  target: Target
  access: Access
  vad: { silenceMs: number; minSpeechMs: number; maxSegmentMs: number; speechThreshold: number }
  asr: {
    provider: 'auto' | 'host' | 'deepseek' | 'mock'
    endpoint: string
    apiKeyEnv: string
    timeoutMs: number
    mockText: string
    speculative: boolean
  }
  model: { provider: string; model: string; reasoningEffort: string; timeoutMs: number; maxTokens: number }
  loop: { maxSteps: number; maxSnapshotChars: number }
  confirm: { browser: 'risky' | 'always' | 'never'; desktop: 'risky' | 'mutating' | 'never'; byVoice: boolean; timeoutMs: number }
  chromium: {
    mode: 'launch' | 'attach'
    endpoint: string
    channel: string
    executablePath: string
    userDataDir: string
    headless: boolean
  }
  ego: { command: string; timeoutMs: number }
  desktop: { reasoningEffort: string }
  registerTools: boolean
}

export const Config: Schema<Config> = Schema.object({
  target: Schema.union(['auto', 'chromium', 'ego', 'desktop'] as const).default('auto')
    .description('Initial control target. auto = Chromium plus desktop control when available.'),
  access: Schema.union(['full', 'ask'] as const).default('full')
    .description('full acts without any prompt, including sending, deleting and paying, and grants DSH app access for the session. ask applies the confirm rules.'),
  vad: Schema.object({
    silenceMs: Schema.natural().min(200).max(3000).default(500).description('Pause that ends a sentence, in milliseconds.'),
    minSpeechMs: Schema.natural().min(50).max(2000).default(250).description('Shorter sounds are ignored.'),
    maxSegmentMs: Schema.natural().min(5000).max(110_000).default(30_000).description('Longer speech is cut at this length.'),
    speechThreshold: Schema.number().min(0.1).max(0.95).default(0.5).description('Speech probability that starts a sentence.'),
  }),
  asr: Schema.object({
    provider: Schema.union(['auto', 'host', 'deepseek', 'mock'] as const).default('auto')
      .description('auto uses ctx.speechToText when mounted, otherwise the DeepSeek ASR API.'),
    endpoint: Schema.string().default('https://api.deepseek.com/v1/tools/asr'),
    apiKeyEnv: Schema.string().default('DEEPSEEK_API_KEY').description('Name of the environment variable holding the key.'),
    timeoutMs: Schema.natural().min(1000).default(20_000),
    mockText: Schema.string().default('').description('Transcript returned by the mock provider.'),
    speculative: Schema.boolean().default(true)
      .description('Upload a sentence after a 250 ms pause and recognise it before the sentence ends. Cloud recognition is billed by duration, so a dropped pause is billed twice.'),
  }),
  model: Schema.object({
    provider: Schema.string().default('').description('Empty follows the default model of DSH.'),
    model: Schema.string().default(''),
    reasoningEffort: Schema.string().default('').description('Empty uses the lowest effort the chosen model lists (off, else none, minimal or low).'),
    timeoutMs: Schema.natural().min(1000).default(45_000),
    maxTokens: Schema.natural().min(128).default(2048),
  }),
  loop: Schema.object({
    maxSteps: Schema.natural().min(1).max(60).default(15),
    maxSnapshotChars: Schema.natural().min(1000).default(12_000),
  }),
  confirm: Schema.object({
    browser: Schema.union(['risky', 'always', 'never'] as const).default('risky'),
    desktop: Schema.union(['risky', 'mutating', 'never'] as const).default('risky')
      .description('risky confirms Enter, send, delete and pay controls, and once per instruction clicks on unnamed targets. mutating confirms every action.'),
    byVoice: Schema.boolean().default(false).description('Accept a spoken "确认" / "confirm" as approval.'),
    timeoutMs: Schema.natural().min(1000).default(60_000),
  }),
  chromium: Schema.object({
    mode: Schema.union(['launch', 'attach'] as const).default('launch'),
    endpoint: Schema.string().default('http://127.0.0.1:9222').description('CDP endpoint used by attach mode.'),
    channel: Schema.string().default('').description('chrome, msedge or chromium. Empty tries chrome, then msedge, then chromium.'),
    executablePath: Schema.string().default(''),
    userDataDir: Schema.string().default('').description('Empty uses $DSH_HOME/realtime-voice/chromium.'),
    headless: Schema.boolean().default(false),
  }),
  ego: Schema.object({
    command: Schema.string().default('').description('Path of ego-browser. Empty searches PATH and ~/.local/bin.'),
    timeoutMs: Schema.natural().min(1000).default(30_000),
  }),
  desktop: Schema.object({
    reasoningEffort: Schema.string().default('low')
      .description('Reasoning effort of the desktop turn. Empty leaves the session selection alone. Default low, not off: this turn checks message recipients.'),
  }),
  registerTools: Schema.boolean().default(true).description('Offer realtime_voice_status and realtime_voice_run to Agents.'),
}) as unknown as Schema<Config>
