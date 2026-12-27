import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { createDecide, pickReasoningEffort } from '../src/agent/model.ts'
import type { DecideRequest } from '../src/agent/loop.ts'

const request: DecideRequest = { system: 's', prompt: 'p', tools: [] }
const live = new AbortController().signal

test('effort prefers explicit config, then off, then none/minimal/low, else omit', () => {
  assert.equal(pickReasoningEffort(['off', 'low', 'high'], 'high'), 'high')
  assert.equal(pickReasoningEffort(['off', 'low', 'high'], ''), 'off')
  assert.equal(pickReasoningEffort(['none', 'low', 'high'], ''), 'none')
  assert.equal(pickReasoningEffort(['minimal', 'high'], ''), 'minimal')
  assert.equal(pickReasoningEffort(['low', 'high'], ''), 'low')
  assert.equal(pickReasoningEffort(['high', 'max'], ''), undefined)
  assert.equal(pickReasoningEffort(['low', 'high'], 'off'), undefined)
  assert.equal(pickReasoningEffort(undefined, ''), undefined)
})

function host(options: { efforts?: string[]; failList?: boolean; failCall?: boolean; seen: Record<string, unknown>[] }) {
  let lists = 0
  const llm = {
    resolveModelInfo: async () => {
      lists++
      if (options.failList) throw new Error('catalog down')
      return { provider: 'p', id: 'm', name: 'm', reasoning: options.efforts ? { efforts: options.efforts.map(id => ({ id, name: id })) } : undefined }
    },
    stream: async function* (call: Record<string, unknown>) {
      options.seen.push(call)
      if (options.failCall && call.reasoningEffort !== undefined) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'does not support reasoning effort', code: 'UNSUPPORTED_REASONING_EFFORT' } } }
        return
      }
      yield { type: 'block-end', block: { type: 'tool-call', name: 'done', arguments: '{"message":"ok"}' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctx = { get: (name: string) => name === 'llm' ? llm : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }) } : undefined } as unknown as Context
  return { ctx, lists: () => lists }
}

test('the voice model uses the lowest listed effort once per model and ignores the session default', async () => {
  const seen: Record<string, unknown>[] = []
  const { ctx, lists } = host({ efforts: ['off', 'high'], seen })
  const decide = createDecide(ctx, { provider: '', model: '', reasoningEffort: '', timeoutMs: 5000, maxTokens: 128 })
  await decide(request, live)
  await decide(request, live)
  assert.equal(lists(), 1)
  assert.equal(seen[0]?.reasoningEffort, 'off')
  assert.equal(seen[1]?.reasoningEffort, 'off')
})

test('an unsupported explicit effort is omitted so the call still runs', async () => {
  const seen: Record<string, unknown>[] = []
  const { ctx } = host({ efforts: ['low', 'high'], seen, failCall: true })
  const decide = createDecide(ctx, { provider: 'p', model: 'm', reasoningEffort: 'off', timeoutMs: 5000, maxTokens: 128 })
  const decision = await decide(request, live)
  assert.equal(decision.calls[0]?.name, 'done')
  assert.equal(seen[0]?.reasoningEffort, undefined)
})

test('a listing failure omits effort instead of sending the session default', async () => {
  const seen: Record<string, unknown>[] = []
  const { ctx } = host({ failList: true, seen })
  const decide = createDecide(ctx, { provider: '', model: '', reasoningEffort: '', timeoutMs: 5000, maxTokens: 128 })
  await decide(request, live)
  assert.equal(seen[0]?.reasoningEffort, undefined)
})

test('a listing failure is not cached, so the next call can still pick a low effort', async () => {
  const seen: Record<string, unknown>[] = []
  let lists = 0
  const llm = {
    resolveModelInfo: async (_provider: string, _model: string, signal?: AbortSignal) => {
      lists++
      if (signal) throw new Error('instruction signal must not be passed')
      if (lists === 1) throw new Error('catalog down')
      return { provider: 'p', id: 'm', name: 'm', reasoning: { efforts: [{ id: 'off', name: 'off' }, { id: 'high', name: 'high' }] } }
    },
    stream: async function* (call: Record<string, unknown>) {
      seen.push(call)
      yield { type: 'block-end', block: { type: 'tool-call', name: 'done', arguments: '{"message":"ok"}' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctx = { get: (name: string) => name === 'llm' ? llm : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }) } : undefined } as unknown as Context
  const decide = createDecide(ctx, { provider: '', model: '', reasoningEffort: '', timeoutMs: 5000, maxTokens: 128 })
  await decide(request, live)
  await decide(request, live)
  assert.equal(lists, 2)
  assert.equal(seen[0]?.reasoningEffort, undefined)
  assert.equal(seen[1]?.reasoningEffort, 'off')
})
