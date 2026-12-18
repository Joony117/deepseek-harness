/** SDK-minimal token accounting across a reasoning-only stop and its retry. */

import { ok } from 'node:assert/strict'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, EMPTY_RESPONSE_CODE, LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ResolvedRetryPolicy, StreamChunk } from '@deepseek-ai/dsh-llm'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: StreamChunk[][]) {
    super()
  }

  override providerRetryPolicy(): ResolvedRetryPolicy {
    return resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 2,
      backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    }, 'test.retryPolicy')
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    ok(entry, 'ScriptedAdapter: script exhausted')
    yield* entry
  }
}

describe('reasoning-only retry token accounting', () => {
  it('counts the discarded attempt and the successful answer once each', async () => {
    const adapter = new ScriptedAdapter([
      [
        { type: 'block-start', index: 0, blockType: 'reasoning' },
        { type: 'reasoning-delta', index: 0, text: 'long unfinished reasoning' },
        { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'long unfinished reasoning' } },
        { type: 'usage', usage: { inputTokens: 690, outputTokens: 31439, cacheReadTokens: 97701 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
      [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: 'done' },
        { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } },
        { type: 'usage', usage: { inputTokens: 73, outputTokens: 200, cacheReadTokens: 98387 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    ])

    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(TokenMeter)
      await ctx.plugin(LlmRetry)
      await ctx.plugin(AgentLoop, {})
      ctx.llm.registerAdapter(['mock'], adapter)

      const { agent } = await ctx.agents.create({ agentOptions: { provider: 'mock', model: 'mock' } })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await agent.whenIdle()

      expect(adapter.requests).toHaveLength(2)
      const events = agent.session.snapshotEvents()
      expect(events.filter(event => event.type === 'assistant/attempt' || event.type === 'llm/retry'
        || event.type === 'llm/retry-started' || event.type === 'assistant/message' || event.type === 'turn/end'))
        .toMatchObject([
          { type: 'assistant/attempt', data: { turn: 1, step: 1 } },
          { type: 'llm/retry', data: { mode: 'normal', retry: 1, failure: { code: EMPTY_RESPONSE_CODE } } },
          { type: 'llm/retry-started', data: { retry: 1 } },
          { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'done' }] } } },
          { type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ])
      expect(ctx.sessionProjections.getProjections(agent.session).values.tokenUsage).toEqual({
        uncachedInputTokens: 763,
        outputTokens: 31639,
        cacheReadTokens: 196088,
        cacheWriteTokens: 0,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
