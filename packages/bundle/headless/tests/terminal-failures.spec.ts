/** Headless exit status after parent summaries fail outside a durable terminal. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, EMPTY_RESPONSE_CODE, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { apply } from '../src/index.ts'
import { internals } from '../src/runner-internals.ts'

const originalInternals = { ...internals }
let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  Object.assign(internals, originalInternals)
  vi.restoreAllMocks()
})

async function harness(adapter?: MockAdapter) {
  const context = new Context()
  ctx = context
  await mountAgentLoopTestDependencies(context)
  await context.plugin(AgentLoop, { agents: [] })
  await context.plugin(AgentDefaultModelConfig, { provider: 'mock', model: 'mock' })
  context.llm.registerAdapter(['mock'], adapter ?? new MockAdapter([
    textResponse('waiting'), textResponse('summary'), textResponse('recovered'),
  ]))
  let out = ''
  let err = ''
  internals.stdout = { write: (chunk: string) => { out += chunk; return true } }
  internals.stderr = { write: (chunk: string) => { err += chunk; return true } }
  const exited = Promise.withResolvers<number>()
  context.provide('appExit', exited.resolve)
  return {
    ctx: context,
    async run(json = false) {
      apply(context, { task: 'delegate', json })
      return { code: await exited.promise, out, err }
    },
  }
}

function followup(parent: Agent): void {
  parent.followup(createUserMessage({ content: [{ type: 'text', text: 'child result' }], source: { kind: 'user' } }))
}

describe('headless terminal failures', () => {
  it.each([
    { failedEvent: 'turn/start', json: false },
    { failedEvent: 'turn/end', json: false },
    { failedEvent: 'turn/start', json: true },
    { failedEvent: 'turn/end', json: true },
  ] as const)('fails after a later $failedEvent cannot commit (json=$json)', async ({ failedEvent, json }) => {
    const test = await harness()
    const failures: unknown[] = []
    test.ctx.on('agent/error', ({ error }) => { failures.push(error) })
    const waitForTreeWork = vi.fn().mockImplementationOnce((parent: Agent) => {
      const append = parent.session.append.bind(parent.session)
      vi.spyOn(parent.session, 'append').mockImplementation((type, data, ...intent) => {
        if (type === failedEvent) throw new Error(`summary ${failedEvent} unavailable`)
        return Reflect.apply(append, undefined, [type, data, ...intent]) as SessionEvent
      })
      followup(parent)
      return Promise.resolve(true)
    }).mockResolvedValue(false)
    test.ctx.provide('subagents', { waitForTreeWork } as never)

    const result = await test.run(json)
    expect(failures).toHaveLength(1)
    expect(result.code).toBe(1)
    expect(result.err).toBe(`dsh: summary ${failedEvent} unavailable\n`)
    if (json) {
      const events = result.out.trim().split('\n').map(line => JSON.parse(line) as { type: string; message?: string })
      expect(events.at(-1)).toEqual({ type: 'error', message: `summary ${failedEvent} unavailable` })
      expect(events.some(event => event.type === 'final')).toBe(false)
    } else {
      expect(result.out).toBe('')
    }
  })

  it.each([false, true])('uses the durable outcome after a summary hook fails (recover=%s)', async (recover) => {
    const test = await harness()
    const waitForTreeWork = vi.fn().mockImplementationOnce((parent: Agent) => {
      const stop = test.ctx.on('agent/pre-step', () => {
        stop()
        throw new Error('summary hook failed')
      })
      followup(parent)
      return Promise.resolve(true)
    }).mockImplementationOnce((parent: Agent) => {
      if (recover) followup(parent)
      return Promise.resolve(recover)
    }).mockResolvedValue(false)
    test.ctx.provide('subagents', { waitForTreeWork } as never)

    await expect(test.run()).resolves.toEqual(recover
      ? { code: 0, out: 'summary\n', err: '' }
      : { code: 1, out: 'waiting\n', err: 'dsh: UNKNOWN: summary hook failed\n' })
  })

  it.each(['turn/start', 'turn/end'] as const)('accepts a recovered summary after a missing %s', async (failedEvent) => {
    const test = await harness()
    const waitForTreeWork = vi.fn().mockImplementationOnce((parent: Agent) => {
      const append = parent.session.append.bind(parent.session)
      let failed = false
      vi.spyOn(parent.session, 'append').mockImplementation((type, data, ...intent) => {
        if (!failed && type === failedEvent) {
          failed = true
          throw new Error(`summary ${failedEvent} unavailable`)
        }
        return Reflect.apply(append, undefined, [type, data, ...intent]) as SessionEvent
      })
      followup(parent)
      return Promise.resolve(true)
    }).mockImplementationOnce((parent: Agent) => {
      followup(parent)
      return Promise.resolve(true)
    }).mockResolvedValue(false)
    test.ctx.provide('subagents', { waitForTreeWork } as never)

    await expect(test.run()).resolves.toEqual({
      code: 0,
      out: 'recovered\n',
      err: '',
    })
  })

  it('ignores a different Agent failure during root completion', async () => {
    const test = await harness()
    const { agent: other } = await test.ctx.agents.create({
      sessionId: SessionId('other'), agentOptions: { provider: 'mock', model: 'mock' },
    })
    test.ctx.on('agent/pre-step', ({ agent }, next) => {
      if (agent === other) throw new Error('another Agent failed')
      return next()
    })
    const waitForTreeWork = vi.fn().mockImplementationOnce(async () => {
      followup(other)
      await other.whenIdle()
      return false
    }).mockResolvedValue(false)
    test.ctx.provide('subagents', { waitForTreeWork } as never)

    await expect(test.run()).resolves.toEqual({ code: 0, out: 'waiting\n', err: '' })
  })

  it.each([false, true])('exits 1 with EMPTY_RESPONSE when the model only emits reasoning (json=%s)', async (json) => {
    const reasoningOnly: StreamChunk[] = [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'stuck thinking forever' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'stuck thinking forever' } },
      { type: 'usage', usage: { inputTokens: 690, outputTokens: 31439, cacheReadTokens: 97701 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const test = await harness(new MockAdapter([reasoningOnly]))

    const result = await test.run(json)
    expect(result.code).toBe(1)
    expect(result.err).toContain(EMPTY_RESPONSE_CODE)
    if (json) {
      const events = result.out.trim().split('\n').map(line => JSON.parse(line) as { type: string; reason?: unknown })
      expect(events.at(-1)).toMatchObject({
        type: 'final',
        text: '',
        reason: {
          kind: 'error',
          error: { code: EMPTY_RESPONSE_CODE },
        },
      })
    }
  })
})
