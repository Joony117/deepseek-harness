import { createTestAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type AssistantStreamFrame, type RequestFinishPayload } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime, { createUserMessage, EMPTY_RESPONSE_CODE, lastAssistantStreamChunk, LlmError } from '@deepseek-ai/dsh-llm'
import type { FinishReason, ImageBlock, LlmFailure, ResolvedRetryPolicy, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { MockAdapter, maxTokensResponse, textResponse, toolCallResponse } from './mock-adapter.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

async function harness(adapter: MockAdapter): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, {})
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function fail(message: string, code: string): () => never {
  return () => {
    throw LlmError.fromFailure({ message: message, code: code })
  }
}

function assistantEvents(events: readonly { type: string }[]): string[] {
  return events.flatMap(event =>
    event.type === 'assistant/message' || event.type === 'assistant/attempt' ? [event.type] : [])
}

describe('agent/request-finish', () => {
  it('does not offer middleware failures to request-finish listeners', async () => {
    const adapter = new MockAdapter([textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-narrow'), { provider: 'mock', model: 'mock' })
    let recoveries = 0
    ctx.on('agent/request', () => {
      throw LlmError.fromFailure({ message: 'middleware failed', code: 'MIDDLEWARE' })
    })
    ctx.on('agent/request-finish', async () => {
      recoveries += 1
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(recoveries).toBe(0)
    expect(adapter.requests).toHaveLength(0)
  })

  it('lets each failed request return a retry action before its turn closes', async () => {
    const adapter = new MockAdapter([
      fail('busy', 'RATE_LIMIT'),
      fail('unavailable', 'SERVICE_UNAVAILABLE'),
      textResponse('ok'),
    ])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-retry'), { provider: 'mock', model: 'mock' })
    const seen: {
      turn: number
      step: number
      failure: LlmFailure
      retryPolicy: ResolvedRetryPolicy | undefined
    }[] = []
    const statuses: string[] = []
    ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent) statuses.push(status)
    })
    const kinds: string[] = []
    let reconciliations = 0
    ctx.on('agent/retry-context', (_payload, next) => {
      reconciliations += 1
      return next()
    })
    ctx.on('agent/request-finish', async ({ agent: subject, turn, step, reason, retryPolicy }, next) => {
      expect(subject).toBe(agent)
      kinds.push(reason.kind)
      if (reason.kind !== 'error' && reason.kind !== 'aborted') return next()
      seen.push({ turn, step, failure: reason.failure, retryPolicy })
      return { kind: 'retry' }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(seen.map(item => ({
      turn: item.turn,
      step: item.step,
      code: item.failure.code,
    }))).toEqual([
      {
        turn: 1,
        step: 1,
        code: 'RATE_LIMIT',
      },
      {
        turn: 1,
        step: 1,
        code: 'SERVICE_UNAVAILABLE',
      },
    ])
    expect(kinds).toEqual(['error', 'error', 'stop'])
    expect(reconciliations).toBe(0)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(seen.map(item => item.retryPolicy)).toEqual([
      expect.objectContaining({ mode: 'normal' }),
      expect.objectContaining({ mode: 'normal' }),
    ])
    expect(statuses).toEqual(['running', 'idle'])
    expect(agent.session.snapshotEvents().flatMap(event =>
      event.type === 'request/header' ? [event.data.reason] : [])).toEqual(['initial'])
  })

  it('lets cancellation win over a retry action', async () => {
    const adapter = new MockAdapter([fail('busy', 'RATE_LIMIT'), textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-cancel'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-finish', async ({ agent: subject }) => {
      subject.cancel({ kind: 'user' })
      return { kind: 'retry' }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
  })

  it('does not retry when a listener fails before returning its action for a failed request', async () => {
    const adapter = new MockAdapter([fail('busy', 'RATE_LIMIT'), textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-listener-failed'), {
      provider: 'mock',
      model: 'mock',
    })
    ctx.on('agent/request-finish', async () => {
      throw new Error('recovery failed')
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'error' } },
    })
  })

  it('offers stop and max-tokens finishes and keeps each reply by default', async () => {
    const adapter = new MockAdapter([textResponse('done'), maxTokensResponse('cut')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-kinds'), { provider: 'mock', model: 'mock' })
    const seen: { reason: FinishReason; logged: string[] }[] = []
    ctx.on('agent/request-finish', ({ agent: subject, reason }, next) => {
      seen.push({ reason, logged: assistantEvents(subject.session.snapshotEvents()) })
      return next()
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    // A reply that is not a failure is logged only after the listeners return.
    expect(seen).toEqual([
      { reason: { kind: 'stop' }, logged: [] },
      { reason: { kind: 'max-tokens' }, logged: ['assistant/message'] },
    ])
    expect(assistantEvents(agent.session.snapshotEvents())).toEqual(['assistant/message', 'assistant/message'])
    expect(agent.session.snapshotEvents().flatMap(event =>
      event.type === 'turn/end' ? [event.data.reason.kind] : [])).toEqual(['completed', 'max-tokens'])
  })

  it("gives listeners each attempt's stream id, config, usage and times", async () => {
    const adapter = new MockAdapter([fail('busy', 'RATE_LIMIT'), textResponse('done')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-payload'), { provider: 'mock', model: 'mock' })
    const streamIds: string[] = []
    ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.type === 'start') streamIds.push(frame.attemptId)
    })
    const seen: {
      attemptId: string
      config: unknown
      header: unknown
      usage: unknown
      startTime: number
      endTime: number
    }[] = []
    ctx.on('agent/request-finish', async ({ agent: subject, attemptId, config, reason, usage, startTime, endTime }) => {
      seen.push({ attemptId, config, header: subject.session.requestHeader()?.config, usage, startTime, endTime })
      return reason.kind === 'error' ? { kind: 'retry' } : undefined
    })

    const before = Date.now()
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    const after = Date.now()

    expect(seen.map(entry => entry.usage)).toEqual([undefined, { inputTokens: 10, outputTokens: 4 }])
    expect(seen.map(entry => entry.attemptId)).toEqual(streamIds)
    expect(new Set(streamIds).size).toBe(2)
    for (const entry of seen) {
      expect(entry.config).toMatchObject({ provider: 'mock', model: 'mock' })
      expect(entry.config).toEqual(entry.header)
    }
    // Each attempt ends no earlier than it starts, and the resent request starts after the discarded one ended.
    const times = seen.flatMap(entry => [entry.startTime, entry.endTime])
    expect(times).toEqual([...times].sort((a, b) => a - b))
    expect(Math.min(...times)).toBeGreaterThanOrEqual(before)
    expect(Math.max(...times)).toBeLessThanOrEqual(after)
  })

  it('logs a failed request as an attempt before its listeners run', async () => {
    const adapter = new MockAdapter([fail('busy', 'RATE_LIMIT')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-failed-order'), { provider: 'mock', model: 'mock' })
    const logged: string[][] = []
    ctx.on('agent/request-finish', ({ agent: subject }, next) => {
      logged.push(assistantEvents(subject.session.snapshotEvents()))
      return next()
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(logged).toEqual([['assistant/attempt']])
  })

  it('discards a reply as an attempt and resends when a listener retries a finish that is not a failure', async () => {
    const adapter = new MockAdapter([maxTokensResponse('cut'), textResponse('whole')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-retry-cut'), { provider: 'mock', model: 'mock' })
    const ends: unknown[] = []
    ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.type === 'end') ends.push(frame.outcome)
    })
    ctx.on('agent/request-finish', async ({ reason }, next) => {
      return reason.kind === 'max-tokens' ? { kind: 'retry' } : next()
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    const events = agent.session.snapshotEvents()
    expect(assistantEvents(events)).toEqual(['assistant/attempt', 'assistant/message'])
    expect(ends).toEqual([
      expect.objectContaining({ kind: 'committed', eventType: 'assistant/attempt' }),
      expect.objectContaining({ kind: 'committed', eventType: 'assistant/message' }),
    ])
    expect(events.filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(events.find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    })
  })

  it('runs beforeResend after the discarded reply is logged and before the request is sent again', async () => {
    const adapter = new MockAdapter([maxTokensResponse('cut'), textResponse('whole')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-before-resend'), { provider: 'mock', model: 'mock' })
    const seen: { logged: string[]; requests: number }[] = []
    ctx.on('agent/request-finish', async ({ agent: subject, reason }, next) => {
      if (reason.kind !== 'max-tokens') return next()
      return {
        kind: 'retry',
        beforeResend: async () => {
          seen.push({ logged: assistantEvents(subject.session.snapshotEvents()), requests: adapter.requests.length })
        },
      }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(seen).toEqual([{ logged: ['assistant/attempt'], requests: 1 }])
    expect(adapter.requests).toHaveLength(2)
    expect(assistantEvents(agent.session.snapshotEvents())).toEqual(['assistant/attempt', 'assistant/message'])
  })

  it('fails the turn without resending when beforeResend rejects', async () => {
    const adapter = new MockAdapter([maxTokensResponse('cut'), textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-before-resend-rejects'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-finish', async () => ({
      kind: 'retry' as const,
      beforeResend: async () => {
        throw new Error('recovery failed')
      },
    }))

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    const events = agent.session.snapshotEvents()
    expect(assistantEvents(events)).toEqual(['assistant/attempt'])
    expect(events.find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'error' } },
    })
  })

  it('does not resend when the turn is cancelled during beforeResend', async () => {
    const adapter = new MockAdapter([maxTokensResponse('cut'), textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-before-resend-cancel'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-finish', async ({ agent: subject }) => ({
      kind: 'retry' as const,
      beforeResend: async () => {
        subject.cancel({ kind: 'user' })
      },
    }))

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    const events = agent.session.snapshotEvents()
    expect(assistantEvents(events)).toEqual(['assistant/attempt'])
    expect(events.find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
  })

  it('does not run beforeResend when the turn is cancelled while the discarded reply is logged', async () => {
    const adapter = new MockAdapter([maxTokensResponse('cut'), textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-cancel-at-attempt'), { provider: 'mock', model: 'mock' })
    let ran = false
    ctx.on('session/event', (_session, event) => {
      if (event.type === 'assistant/attempt') agent.cancel({ kind: 'user' })
    })
    ctx.on('agent/request-finish', async () => ({
      kind: 'retry' as const,
      beforeResend: async () => {
        ran = true
      },
    }))

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(ran).toBe(false)
    expect(adapter.requests).toHaveLength(1)
    const events = agent.session.snapshotEvents()
    expect(assistantEvents(events)).toEqual(['assistant/attempt'])
    expect(events.find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
  })

  it('keeps the received text as an interrupted message when cancellation lands during a listener', async () => {
    const adapter = new MockAdapter([textResponse('whole'), textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-cancel-reply'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-finish', async ({ agent: subject }) => {
      subject.cancel({ kind: 'user' })
      return { kind: 'retry' }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    const events = agent.session.snapshotEvents()
    expect(assistantEvents(events)).toEqual(['assistant/message'])
    expect(events.find(event => event.type === 'assistant/message')).toMatchObject({
      data: { interrupted: true, message: { content: [{ type: 'text', text: 'whole' }] } },
    })
    expect(events.find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
  })

  it('records the reply as an attempt when a listener throws for a finish that is not a failure', async () => {
    const adapter = new MockAdapter([textResponse('whole'), textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('request-finish-listener-throws'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-finish', async () => {
      throw new Error('listener failed')
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    const events = agent.session.snapshotEvents()
    expect(assistantEvents(events)).toEqual(['assistant/attempt'])
    expect(events.find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'error' } },
    })
  })
})

const attemptUsage: TokenUsage = { inputTokens: 690, outputTokens: 31439, cacheReadTokens: 97701 }

function withReasoning(tail: StreamChunk[] = [
  { type: 'usage', usage: attemptUsage },
  { type: 'finish', reason: { kind: 'stop' } },
]): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'planning' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'planning' } },
    ...tail.map((chunk) => {
      if ('index' in chunk) return { ...chunk, index: chunk.index + 1 }
      return chunk
    }),
  ]
}

describe('reasoning-only completion recovery', () => {
  async function setup(script: StreamChunk[][], provider = 'mock') {
    const adapter = new MockAdapter(script)
    const ctx = await harness(adapter)
    onTestFinished(() => ctx.fiber.dispose())
    const agent = await createTestAgent(ctx, brandString<SessionId>('reasoning'), { provider, model: 'mock' })
    const starts: string[] = []
    const ends: Extract<AssistantStreamFrame, { type: 'end' }>[] = []
    ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.type === 'start') starts.push(frame.attemptId)
      if (frame.type === 'end') ends.push(frame)
    })

    async function run() {
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      expect(starts).toHaveLength(adapter.requests.length)
      expect(new Set(starts).size).toBe(starts.length)
      expect(ends.map(frame => frame.attemptId)).toEqual(starts)
      expect(ends.map(frame => frame.outcome)).toEqual(events
        .filter(event => event.type === 'assistant/attempt' || event.type === 'assistant/message')
        .map(event => ({ kind: 'committed', eventType: event.type, seq: event.seq })))
      return events
    }

    return { ctx, adapter, agent, starts, run }
  }

  function retryOnce(ctx: Context) {
    const seen: RequestFinishPayload[] = []
    const logged: string[][] = []
    ctx.on('agent/request-finish', async (payload, next) => {
      seen.push(payload)
      logged.push(assistantEvents(payload.agent.session.snapshotEvents()))
      const { reason } = payload
      if (reason.kind === 'error' && reason.failure.code === EMPTY_RESPONSE_CODE && seen.length === 1) {
        return { kind: 'retry' }
      }
      return next()
    })
    return { seen, logged }
  }

  it.each<[string, StreamChunk[]]>([
    ['reasoning alone', withReasoning()],
    ['reasoning with whitespace', withReasoning(textResponse('  \n\t '))],
    ['a tool-calls finish without a tool block', withReasoning([{ type: 'finish', reason: { kind: 'tool-calls' } }])],
  ])('retries %s in the same step and keeps the original stream', async (_label, chunks) => {
    const { ctx, adapter, starts, run } = await setup([chunks, textResponse('answer')])
    const { seen, logged } = retryOnce(ctx)

    const before = Date.now()
    const events = await run()
    const after = Date.now()

    expect(adapter.requests).toHaveLength(2)
    expect(adapter.requests[1]?.messages).toEqual(adapter.requests[0]?.messages)
    expect(events.filter(event => event.type === 'step/start')).toHaveLength(1)
    expect(logged).toEqual([['assistant/attempt'], ['assistant/attempt']])
    expect(seen.map(payload => payload.attemptId)).toEqual(starts)
    expect(seen.map(payload => payload.reason)).toMatchObject([
      { kind: 'error', failure: { code: EMPTY_RESPONSE_CODE } }, { kind: 'stop' },
    ])
    const usage = chunks.find(chunk => chunk.type === 'usage')?.usage
    expect(seen[0]?.usage).toEqual(usage)
    expect(seen[0]?.retryPolicy).toBe(ctx.llm.providerRetryPolicy('mock'))
    const times = seen.flatMap(payload => [payload.startTime, payload.endTime])
    expect(times).toEqual([...times].sort((a, b) => a - b))
    expect(Math.min(...times)).toBeGreaterThanOrEqual(before)
    expect(Math.max(...times)).toBeLessThanOrEqual(after)
    expect(assistantEvents(events)).toEqual(['assistant/attempt', 'assistant/message'])
    const stream = events.find(event => event.type === 'assistant/attempt')?.data.stream ?? []
    expect(lastAssistantStreamChunk(stream, 'usage')?.usage).toEqual(usage)
    expect(lastAssistantStreamChunk(stream, 'finish')).toEqual(chunks.at(-1))
    expect(events.find(event => event.type === 'assistant/message')?.data.message.content)
      .toEqual([{ type: 'text', text: 'answer' }])
    expect(events.find(event => event.type === 'turn/end')?.data.reason).toEqual({ kind: 'completed' })
  })

  it('reports one terminal LlmError when the retry also ends with only reasoning', async () => {
    const { ctx, adapter, run } = await setup([withReasoning(), withReasoning()])
    const { seen, logged } = retryOnce(ctx)
    const errors: unknown[] = []
    ctx.on('agent/error', ({ error }) => { errors.push(error) })

    const events = await run()

    expect(adapter.requests).toHaveLength(2)
    expect(seen.map(payload => payload.reason)).toMatchObject([
      { kind: 'error', failure: { code: EMPTY_RESPONSE_CODE } },
      { kind: 'error', failure: { code: EMPTY_RESPONSE_CODE } },
    ])
    expect(logged).toEqual([['assistant/attempt'], ['assistant/attempt', 'assistant/attempt']])
    expect(assistantEvents(events)).toEqual(['assistant/attempt', 'assistant/attempt'])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(LlmError)
    expect(errors[0]).toMatchObject({ code: EMPTY_RESPONSE_CODE })
    expect(events.filter(event => event.type === 'turn/end')).toMatchObject([
      { data: { reason: { kind: 'error', error: { code: EMPTY_RESPONSE_CODE } } } },
    ])
  })

  it('fails a middleware-owned request without a provider policy or finish listener', async () => {
    const { ctx, adapter, run } = await setup([withReasoning()], 'virtual')
    ctx.on('llm/stream', options => adapter.stream(options))

    const events = await run()

    expect(adapter.requests).toHaveLength(1)
    expect(assistantEvents(events)).toEqual(['assistant/attempt'])
    expect(events.find(event => event.type === 'turn/end')?.data.reason)
      .toMatchObject({ kind: 'error', error: { code: EMPTY_RESPONSE_CODE } })
  })

  it('allows a listener to retry an incomplete block after reasoning before final assembly', async () => {
    const incomplete = withReasoning([
      { type: 'block-start', index: 0, blockType: 'image' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const { ctx, run } = await setup([incomplete, textResponse('answer')])
    const reasons: FinishReason[] = []
    ctx.on('agent/request-finish', async ({ reason }, next) => {
      reasons.push(reason)
      if (reasons.length === 1) return { kind: 'retry' }
      return next()
    })

    const events = await run()

    expect(reasons).toEqual([{ kind: 'stop' }, { kind: 'stop' }])
    expect(assistantEvents(events)).toEqual(['assistant/attempt', 'assistant/message'])
    expect(events.find(event => event.type === 'turn/end')?.data.reason).toEqual({ kind: 'completed' })
  })

  it.each(['error', 'aborted'] as const)('preserves the adapter failure for a reasoning-only %s', async (kind) => {
    const reason = { kind, failure: { code: 'PROVIDER_FAILURE', message: 'request failed' } }
    const { ctx, run } = await setup([withReasoning([{ type: 'finish', reason }])])
    const { seen } = retryOnce(ctx)

    const events = await run()

    expect(seen.map(payload => payload.reason)).toEqual([reason])
    expect(assistantEvents(events)).toEqual(['assistant/attempt'])
    expect(events.find(event => event.type === 'turn/end')?.data.reason).toEqual({ kind: 'error', error: reason.failure })
  })

  it('keeps a single failed attempt when cancellation interrupts beforeResend', async () => {
    const { ctx, adapter, run } = await setup([withReasoning(), textResponse('unused')])
    ctx.on('agent/request-finish', async ({ agent, reason }, next) => {
      if (reason.kind !== 'error' || reason.failure.code !== EMPTY_RESPONSE_CODE) return next()
      return {
        kind: 'retry',
        beforeResend: async () => { agent.cancel({ kind: 'user' }) },
      }
    })

    const events = await run()

    expect(adapter.requests).toHaveLength(1)
    expect(assistantEvents(events)).toEqual(['assistant/attempt'])
    expect(events.find(event => event.type === 'turn/end')?.data.reason)
      .toEqual({ kind: 'aborted', reason: { kind: 'user' } })
  })

  it.each(['blocked', 'aborted', 'error'] as const)('reports %s ahead of an earlier max-tokens step', async (kind) => {
    const { ctx, adapter, run } = await setup([maxTokensResponse('cut'), withReasoning()])
    ctx.on('agent/turn-stopping', ({ agent }) => {
      if (adapter.requests.length === 1) {
        agent.steer(createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }))
      }
    })
    ctx.on('agent/pre-step', async ({ agent, step }, next) => {
      if (step === 2 && kind === 'blocked') return { kind: 'reject' }
      if (step === 2 && kind === 'aborted') agent.cancel({ kind: 'user' })
      return next()
    })

    const events = await run()

    const reasons = events.flatMap(event => event.type === 'turn/end' ? [event.data.reason] : [])
    expect(reasons).toMatchObject([{ kind }])
    if (kind === 'error') expect(reasons[0]).toMatchObject({ error: { code: EMPTY_RESPONSE_CODE } })
  })

  it.each(['steer', 'inject'] as const)('honors next-step input from %s during reasoning', async (method) => {
    const { ctx, adapter, agent, run } = await setup([withReasoning(), textResponse('steered reply')])
    const { seen } = retryOnce(ctx)
    ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.type === 'chunk' && frame.chunk.type === 'reasoning-delta') {
        agent[method](createUserMessage({ content: [{ type: 'text', text: 'change direction' }], source: { kind: 'user' } }))
      }
    })

    const events = await run()

    expect(seen.map(payload => payload.reason.kind)).toEqual(['stop', 'stop'])
    expect(adapter.requests).toHaveLength(2)
    expect(adapter.requests[1]?.messages.at(-1)).toMatchObject({
      role: 'user', content: [{ type: 'text', text: 'change direction' }],
    })
    expect(assistantEvents(events)).toEqual(['assistant/message', 'assistant/message'])
    expect(events.find(event => event.type === 'turn/end')?.data.reason).toEqual({ kind: 'completed' })
  })

  it('dispatches a tool call after reasoning and sends its result to the model', async () => {
    const { ctx, adapter, run } = await setup([withReasoning(toolCallResponse('c1', 'ping', {})), textResponse('done')])
    const { seen } = retryOnce(ctx)
    let executions = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'ping',
      description: 'ping',
      parameters: {},
      async execute() {
        executions += 1
        return [{ type: 'text', text: 'pong' }]
      },
    }))

    const events = await run()

    expect(seen.map(payload => payload.reason.kind)).toEqual(['tool-calls', 'stop'])
    expect(executions).toBe(1)
    expect(adapter.requests).toHaveLength(2)
    expect(adapter.requests[1]?.messages.find(message => message.role === 'tool')).toMatchObject({
      toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'pong' }],
    })
    expect(assistantEvents(events)).toEqual(['assistant/message', 'assistant/message'])
    expect(events.find(event => event.type === 'turn/end')?.data.reason).toEqual({ kind: 'completed' })
  })

  const image: ImageBlock = {
    type: 'image',
    attachment: {
      attachmentId: brandString<ImageBlock['attachment']['attachmentId']>(`sha256:${'a'.repeat(64)}`),
      mediaType: 'image/png', bytes: 1, width: 1, height: 1,
    },
  }

  it.each<[string, StreamChunk[], 'completed' | 'max-tokens']>([
    ['visible text after reasoning', withReasoning(textResponse(' answer ')), 'completed'],
    ['an image after reasoning', withReasoning([
      { type: 'block-start', index: 0, blockType: 'image' },
      { type: 'block-end', index: 0, block: image },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), 'completed'],
    ['no blocks', [{ type: 'finish', reason: { kind: 'stop' } }], 'completed'],
    ['whitespace alone', textResponse('  '), 'completed'],
    ['truncated reasoning', withReasoning([{ type: 'finish', reason: { kind: 'max-tokens', maxTokens: 12 } }]), 'max-tokens'],
  ])('keeps the original finish for %s', async (_label, chunks, outcome) => {
    const { ctx, adapter, run } = await setup([chunks])
    const { seen } = retryOnce(ctx)

    const events = await run()

    expect(adapter.requests).toHaveLength(1)
    expect(seen.map(payload => payload.reason)).toEqual([chunks.find(chunk => chunk.type === 'finish')?.reason])
    expect(assistantEvents(events)).toEqual(['assistant/message'])
    expect(events.find(event => event.type === 'turn/end')?.data.reason).toEqual({ kind: outcome })
  })
})
