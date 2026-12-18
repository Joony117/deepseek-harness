/** Verifies token totals accumulate failed reasoning-only attempts across llm-retry. */

import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ResolvedRetryPolicy, StreamChunk } from '@deepseek-ai/dsh-llm'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolRuntime from '@deepseek-ai/dsh-tools'

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly policy: ResolvedRetryPolicy

  constructor(private readonly script: StreamChunk[][]) {
    super()
    this.policy = resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 2,
      backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    }, 'test.retryPolicy')
  }

  override providerRetryPolicy(): ResolvedRetryPolicy {
    return this.policy
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('ScriptedAdapter: script exhausted')
    yield* entry
  }
}

describe('reasoning-only retry token accounting', () => {
  it('includes the failed reasoning-only assistant/attempt tokens in session tokenUsage totals', async () => {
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
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolExecutor)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(TokenMeter)
      await ctx.plugin(LlmRetry)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['mock'], adapter)

      const agent = await ctx.agentLoop.create(SessionId('reasoning-only-usage'), { provider: 'mock', model: 'mock' })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await agent.whenIdle()

      expect(adapter.requests).toHaveLength(2)
      const events = agent.session.snapshotEvents()
      expect(events.filter(event => event.type === 'assistant/attempt')).toHaveLength(1)
      expect(events.filter(event => event.type === 'llm/retry')).toHaveLength(1)
      expect(events.filter(event => event.type === 'llm/retry-started')).toHaveLength(1)
      expect(events.findLast(event => event.type === 'turn/end')).toMatchObject({
        type: 'turn/end',
        data: { reason: { kind: 'completed' } },
      })
      expect(ctx.sessionProjections.snapshot(agent.session).values.tokenUsage).toEqual({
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
