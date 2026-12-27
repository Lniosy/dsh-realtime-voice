/** Host entry of dsh-realtime-voice. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createDecide } from './agent/model.ts'
import { ChromiumBackend } from './browser/chromium.ts'
import { EgoBackend } from './browser/ego.ts'
import type { Config as PluginConfig } from './config.ts'
import { VoiceController } from './controller.ts'
import { DesktopBackend } from './desktop/dsh-cua.ts'
import { createNativeDesktop } from './desktop/native.ts'
import { registerRoutes } from './server.ts'
import { createRecognizer } from './voice/asr-local.ts'

export { Config } from './config.ts'
export const name = 'realtime-voice'
export const inject = ['tools', 'llm']

export function apply(ctx: Context, config: PluginConfig): void {
  const dataDir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'realtime-voice')
  // The closure is read only after construction, when the panel or an instruction asks for a session.
  const holder: { controller?: VoiceController } = {}
  const desktop = new DesktopBackend(ctx, () => holder.controller?.selectedSession ?? null,
    async (request, signal) => await holder.controller?.choose(request, signal), process.platform, config.desktop.reasoningEffort)
  const controller = new VoiceController({
    config, desktop,
    recognizer: createRecognizer(() => ctx.get('speechToText'), config.asr),
    browsers: { chromium: new ChromiumBackend(config.chromium, dataDir), ego: new EgoBackend(config.ego) },
    decide: createDecide(ctx, config.model),
    fast: createNativeDesktop({ onChange: () => { holder.controller?.sessionsChanged() } }),
  })
  holder.controller = controller
  ctx.effect(() => () => controller.dispose(), 'realtime-voice: controller')

  // Keep the session list and desktop availability in the panel current.
  ctx.on('agent/created', () => { controller.sessionsChanged(); return undefined })
  ctx.on('agent/disposed', () => { controller.sessionsChanged() })
  ctx.on('agent/status', () => { controller.sessionsChanged() })

  // Profiles without a web server still get the tools.
  ctx.inject(['webServer'], (web: Context) => { registerRoutes(web, controller) })

  if (!config.registerTools) return
  ctx.tools.register(defineTool({
    name: 'realtime_voice_status',
    description: 'Report whether voice control is idle and which speech, browser and desktop backends are available.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute() {
      await controller.refresh()
      const { phase, target, capabilities } = controller.state()
      return JSON.stringify({ phase, target, capabilities })
    },
  }))
  ctx.tools.register(defineTool({
    name: 'realtime_voice_run',
    description: 'Carry out one short instruction in the browser controlled by the realtime voice plugin. '
      + 'Depending on the access mode, risky actions run at once or ask the user in the voice panel. Fails while a spoken instruction is running.',
    parameters: { instruction: { type: 'string', required: true, description: 'One concrete instruction in natural language.' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      const result = await controller.runForTool(args.instruction, exec.signal)
      return `${result.completed ? 'Completed' : 'Not completed'}: ${result.message}`
    },
  }))
}
