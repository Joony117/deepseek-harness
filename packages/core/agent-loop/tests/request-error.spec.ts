import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime, { createUserMessage, EMPTY_RESPONSE_CODE, lastAssistantStreamChunk, LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmFailure, ResolvedRetryPolicy, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

async function harness(adapter: MockAdapter): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function fail(message: string, code: string): () => never {
  return () => {
    throw LlmError.fromFailure({ message: message, code: code })
  }
}

describe('agent/request-error', () => {
  it('does not offer middleware failures to request recovery', async () => {
    const adapter = new MockAdapter([textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('request-error-narrow'), { provider: 'mock', model: 'mock' })
    let recoveries = 0
    ctx.on('agent/request', () => {
      throw LlmError.fromFailure({ message: 'middleware failed', code: 'MIDDLEWARE' })
    })
    ctx.on('agent/request-error', async () => {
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
    const agent = await ctx.agentLoop.create(SessionId('request-error-retry'), { provider: 'mock', model: 'mock' })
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
    ctx.on('agent/request-error', async ({ agent: subject, turn, step, failure, retryPolicy }) => {
      expect(subject).toBe(agent)
      seen.push({ turn, step, failure, retryPolicy })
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
    const agent = await ctx.agentLoop.create(SessionId('request-error-cancel'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-error', async ({ agent: subject }) => {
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

  it('does not retry when the recovery listener fails before returning its action', async () => {
    const adapter = new MockAdapter([fail('busy', 'RATE_LIMIT'), textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('request-error-recovery-failed'), {
      provider: 'mock',
      model: 'mock',
    })
    ctx.on('agent/request-error', async () => {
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
})

function reasoningOnlyResponse(
  reasoning: string,
  options: {
    blankText?: string
    finishKind?: 'stop' | 'max-tokens'
    usage?: TokenUsage
  } = {},
): StreamChunk[] {
  const chunks: StreamChunk[] = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: reasoning },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } },
  ]
  if (options.blankText !== undefined) {
    chunks.push(
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: options.blankText },
      { type: 'block-end', index: 1, block: { type: 'text', text: options.blankText } },
    )
  }
  chunks.push(
    { type: 'usage', usage: options.usage ?? { inputTokens: 100, outputTokens: 500 } },
    { type: 'finish', reason: { kind: options.finishKind ?? 'stop' } },
  )
  return chunks
}

describe('reasoning-only empty completion recovery', () => {
  it('retries a thinking-only stop via assistant/attempt and completes on a good reply', async () => {
    const attemptUsage: TokenUsage = { inputTokens: 690, outputTokens: 31439, cacheReadTokens: 97701 }
    const adapter = new MockAdapter([
      reasoningOnlyResponse('thinking without answer', { usage: attemptUsage }),
      textResponse('final answer'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('reasoning-only-retry'), { provider: 'mock', model: 'mock' })
    const seenCodes: string[] = []
    ctx.on('agent/request-error', async ({ failure }) => {
      seenCodes.push(failure.code)
      return { kind: 'retry' }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(seenCodes).toEqual([EMPTY_RESPONSE_CODE])
    expect(adapter.requests).toHaveLength(2)
    const events = agent.session.snapshotEvents()
    const attempts = events.filter(event => event.type === 'assistant/attempt')
    expect(attempts).toHaveLength(1)
    expect(lastAssistantStreamChunk(attempts[0]!.data.stream, 'usage')?.usage).toEqual(attemptUsage)
    const messages = events.filter(event => event.type === 'assistant/message')
    expect(messages).toHaveLength(1)
    expect(messages[0]!.data.message.content).toEqual([{ type: 'text', text: 'final answer' }])
    expect(events.findLast(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    })
  })

  it('ends the turn with EMPTY_RESPONSE error when every attempt is thinking-only', async () => {
    const adapter = new MockAdapter([
      reasoningOnlyResponse('first dead end'),
      reasoningOnlyResponse('second dead end'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('reasoning-only-exhaust'), { provider: 'mock', model: 'mock' })
    let retries = 0
    ctx.on('agent/request-error', async () => {
      if (retries === 0) {
        retries += 1
        return { kind: 'retry' }
      }
      return undefined
    })
    const errors: unknown[] = []
    ctx.on('agent/error', ({ error }) => { errors.push(error) })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'assistant/attempt')).toHaveLength(2)
    expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(0)
    expect(events.findLast(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: {
        reason: {
          kind: 'error',
          error: { code: EMPTY_RESPONSE_CODE },
        },
      },
    })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(LlmError)
    expect((errors[0] as LlmError).code).toBe(EMPTY_RESPONSE_CODE)
  })

  it('treats thinking plus whitespace-only text identically to thinking-only', async () => {
    const adapter = new MockAdapter([
      reasoningOnlyResponse('mulling', { blankText: '  \n\t  ' }),
      textResponse('recovered'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('reasoning-blank-text'), { provider: 'mock', model: 'mock' })
    const seenCodes: string[] = []
    ctx.on('agent/request-error', async ({ failure }) => {
      seenCodes.push(failure.code)
      return { kind: 'retry' }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(seenCodes).toEqual([EMPTY_RESPONSE_CODE])
    expect(adapter.requests).toHaveLength(2)
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'assistant/attempt')).toHaveLength(1)
    expect(events.findLast(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    })
  })

  it('lets queued user steering drive the next step without retry or error', async () => {
    const adapter = new MockAdapter([
      reasoningOnlyResponse('thinking before steering'),
      textResponse('steered reply'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('reasoning-steered'), { provider: 'mock', model: 'mock' })
    let requestErrors = 0
    ctx.on('agent/request-error', async () => {
      requestErrors += 1
      return { kind: 'retry' }
    })
    let steered = false
    ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject === agent && !steered && frame.type === 'chunk' && frame.chunk.type === 'reasoning-delta') {
        steered = true
        agent.steer(createUserMessage({ content: [{ type: 'text', text: 'change direction' }], source: { kind: 'user' } }))
      }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(steered).toBe(true)
    expect(requestErrors).toBe(0)
    expect(adapter.requests).toHaveLength(2)
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'assistant/attempt')).toHaveLength(0)
    expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(2)
    expect(events.findLast(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    })
  })

  it('returns immediate max-tokens without retry for a thinking-only max-tokens stop', async () => {
    const adapter = new MockAdapter([
      reasoningOnlyResponse('hit output ceiling', { finishKind: 'max-tokens' }),
      textResponse('unused'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('reasoning-max-tokens'), { provider: 'mock', model: 'mock' })
    let requestErrors = 0
    ctx.on('agent/request-error', async () => {
      requestErrors += 1
      return { kind: 'retry' }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(requestErrors).toBe(0)
    expect(adapter.requests).toHaveLength(1)
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'assistant/attempt')).toHaveLength(0)
    expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(1)
    expect(events.findLast(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'max-tokens' } },
    })
  })

  it('does not treat reasoning followed by a tool call as reasoning-only', async () => {
    const chunks: StreamChunk[] = [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'plan tool call' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'plan tool call' } },
      ...toolCallResponse('c1', 'ping', {}).map(chunk =>
        'index' in chunk ? { ...chunk, index: chunk.index + 1 } : chunk),
    ]
    const adapter = new MockAdapter([chunks, textResponse('done')])
    const ctx = await harness(adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'ping',
      description: 'ping',
      parameters: {},
      execute: async () => [{ type: 'text', text: 'pong' }],
    }))
    const agent = await ctx.agentLoop.create(SessionId('reasoning-with-tool'), { provider: 'mock', model: 'mock' })
    let requestErrors = 0
    ctx.on('agent/request-error', async () => {
      requestErrors += 1
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(requestErrors).toBe(0)
    expect(adapter.requests).toHaveLength(2)
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    })
  })
})
