/** Automatic failure markers, retry decisions and pressure pause ownership. */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createLiveSession, createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import BasicCompactionEngine, { type BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import type { SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import LlmRuntime, {
  CONTEXT_WINDOW_EXCEEDED_CODE, createMessage, createToolResultMessage, createUserMessage, LlmError,
  type FinishReason, type LlmAttemptId, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

const route = { provider: 'local', model: 'small' }
const switched = { provider: 'local', model: 'other' }
const signal = new AbortController().signal
const overflow: FinishReason = {
  kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'context full' },
}

class TemplateEngine extends BasicCompactionEngine {
  override async summarize(): Promise<SummaryResult> {
    return { ...route, summary: [{ type: 'text', text: 'Short checkpoint.' }] }
  }
}

function ownerOf(session: Session): Agent {
  return { session, options: route, model: { current: () => route } } as Agent
}

function history(session: Session, turn: number): void {
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'prior history '.repeat(500) }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn, step: 1 })
  if (turn === 1) session.append('request/header', { header: { config: route }, reason: 'initial' })
  session.append('assistant/message', {
    turn, step: 1, stream: [],
    message: createMessage({
      role: 'assistant', content: [{ type: 'text', text: 'Read.' }], source: { kind: 'model', ...route },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

async function fixture(config: BasicCompactionConfig = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TokenMeter)
  const info = vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation(async (provider, model) => ({
    provider, id: model, name: model, context: { contextWindow: 8_000 },
  }))
  const warnings = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
  const engine = new TemplateEngine(ctx, {
    headroomTokens: 0, thresholdRatio: 0.1, maxTokens: 64, quoteTokens: 0, ...config,
  })
  const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('pressure') })
  history(session, 1)
  session.append('turn/start', { turn: 2 })
  const owner = ownerOf(session)
  const next = vi.fn(async () => ({ kind: 'enter' as const, messages: [] }))
  const step = (modelSelection = route, abort = signal, agent = owner) => agentEvents(ctx, agent).waterfall(
    'agent/pre-step', { modelSelection, messages: [], turn: 2, step: 1, signal: abort }, next,
  )
  const delegate = vi.fn(async () => undefined)
  const finish = (reason: FinishReason = overflow, abort = signal) => agentEvents(ctx, owner).waterfall(
    'agent/request-finish', {
      turn: 2, step: 1, attemptId: brandString<LlmAttemptId>('attempt:1'), config: route,
      reason, startTime: 0, endTime: 1, retryPolicy: undefined, signal: abort,
    }, delegate,
  )
  return { ctx, engine, session, info, warnings, step, next, finish, delegate }
}

async function markers(session: Session) {
  return (await session.readEvents()).filter(event => event.type === 'compaction/start' || event.type === 'compaction/end')
}

describe('automatic compaction failure bracket', () => {
  it('stops step admission when the recorded summary context differs from the retained suffix', async () => {
    const { ctx, session, step, next } = await fixture({ maxPressureFailures: 1 })
    ctx.on('compaction/summary-context', () => session.surface.nodes)
    await expect(step()).rejects.toMatchObject({ code: 'INVALID_REPLAY_STATE' })
    await expect(step()).rejects.toMatchObject({ code: 'INVALID_REPLAY_STATE' })
    expect(next).not.toHaveBeenCalled()
    expect(session.surface.replaceGeneration).toBe(0)
  })

  it('checks a warm below-threshold session without reading the log back to its start', async () => {
    const { ctx, engine } = await fixture({ thresholdRatio: 0.8 })
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('warm-pressure') })
    history(session, 1)
    const owner = ownerOf(session)
    await expect(engine.compactIfNeeded(owner, 'pressure', signal)).resolves.toBeNull()
    const reads = vi.spyOn(session, 'eventAt')
    await expect(engine.compactIfNeeded(owner, 'pressure', signal)).resolves.toBeNull()
    expect(reads).not.toHaveBeenCalledWith(0)
  })

  it('appends adjacent markers in one batch for each failed lookup in the open turn', async () => {
    const { step, next, session, info } = await fixture()
    const append = vi.spyOn(session, 'append')
    info.mockRejectedValueOnce(new Error('model unavailable')).mockRejectedValueOnce('route offline')
    await expect(step()).resolves.toEqual({ kind: 'enter', messages: [] })
    await step()
    expect(next).toHaveBeenCalledTimes(2)
    expect(append).toHaveBeenCalledTimes(2)
    expect(append).toHaveBeenCalledWith([
      ['compaction/start', expect.objectContaining({ turn: 2 })],
      ['compaction/end', expect.objectContaining({ turn: 2, error: 'automatic compaction (step pressure) failed: route offline' })],
    ])
    const events = await markers(session)
    expect(events).toHaveLength(4)
    for (const [index, value] of ['model unavailable', 'route offline'].entries()) {
      const start = events[2 * index]
      expect(start).toMatchObject({ type: 'compaction/start', data: { turn: 2 } })
      expect(events[2 * index + 1]).toMatchObject({
        type: 'compaction/end', seq: Number(start?.seq) + 1,
        data: { turn: 2, compactionId: start?.data.compactionId, error: `automatic compaction (step pressure) failed: ${value}` },
      })
    }
    expect(events[0]?.data.compactionId).not.toBe(events[2]?.data.compactionId)
    expect((await session.readEvents()).some(event => event.type === 'compaction/summary')).toBe(false)
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    info.mockRejectedValueOnce(new Error('outside a turn'))
    await step()
    expect(await markers(session)).toEqual(events)
  })

  it('leaves the region error as the only close', async () => {
    const { step, engine, session } = await fixture()
    vi.spyOn(engine, 'summarize').mockRejectedValueOnce(new Error('summary failed'))
    await step()
    expect(await markers(session)).toMatchObject([
      { type: 'compaction/start' }, { type: 'compaction/end', data: { error: 'summary failed' } },
    ])
  })

  it('never opens a diagnostic over an unmatched start behind another close', async () => {
    const { ctx, step, session, info, engine } = await fixture()
    const first = { turn: 2, compactionId: brandString<CompactionId>('first') }
    const second = { turn: 2, compactionId: brandString<CompactionId>('second') }
    session.append('compaction/start', first)
    session.append('compaction/start', second)
    session.append('compaction/end', first)
    info.mockRejectedValueOnce(new Error('lookup failed'))
    await step()
    await step()
    expect(await markers(session)).toHaveLength(3)
    expect(session.surface.replaceGeneration).toBe(0)
    const [start, end] = session.surface.nodes
    if (start === undefined || end === undefined) throw new Error('expected the first turn')
    await expect(engine.compactRegion(start, end, ownerOf(session))).rejects.toMatchObject({ code: 'busy' })
    const restored = await createUnpublishedSession(ctx, {
      id: brandString<SessionId>('overlap-restored'), seed: await session.readEvents(),
    })
    await step(route, signal, ownerOf(restored))
    expect(restored.surface.replaceGeneration).toBeGreaterThan(0)
  })

  it('respects a rejected close until a constructor seed releases its lock', async () => {
    const { ctx, step, info, session, engine } = await fixture()
    vi.spyOn(engine, 'summarize').mockImplementationOnce(async () => {
      vi.spyOn(session, 'append').mockImplementationOnce(() => { throw new Error('close rejected') })
      throw new Error('region failure')
    })
    await step()
    await step()
    expect(await markers(session)).toMatchObject([{ type: 'compaction/start' }])
    const restored = await createUnpublishedSession(ctx, {
      id: brandString<SessionId>('resumed'), seed: await session.readEvents(),
    })
    info.mockRejectedValueOnce(new Error('new lifecycle'))
    await step(route, signal, ownerOf(restored))
    expect(await markers(restored)).toMatchObject([
      { type: 'compaction/start' }, { type: 'compaction/start' },
      { type: 'compaction/end', data: { error: 'automatic compaction (step pressure) failed: new lifecycle' } },
    ])
  })

  it('continues once even if both the diagnostic batch and the warning sink reject', async () => {
    const { step, session, next, info, warnings } = await fixture()
    info.mockRejectedValueOnce(new Error('offline'))
    vi.spyOn(session, 'append').mockImplementationOnce(() => { throw new Error('rejected') })
    warnings.mockImplementation(() => { throw new Error('logger unavailable') })
    await step()
    expect(await markers(session)).toEqual([])
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('deduplicates configuration warnings and excludes cancellation from both diagnostics and the pause', async () => {
    const { step, session, info, warnings } = await fixture({ maxPressureFailures: 1 })
    const noWindow = { provider: route.provider, id: route.model, name: route.model }
    info.mockResolvedValueOnce(noWindow).mockResolvedValueOnce(noWindow)
    await step()
    await step()
    expect(warnings).toHaveBeenCalledTimes(1)
    const controller = new AbortController()
    info.mockImplementationOnce(async () => {
      controller.abort()
      return { ...noWindow, context: { contextWindow: 8_000 } }
    })
    await step(route, controller.signal)
    info.mockRejectedValueOnce(new LlmError('cancelled lookup', 'ABORTED'))
    await step()
    expect(await markers(session)).toEqual([])
    await step()
    expect(await markers(session)).toMatchObject([{ type: 'compaction/start' }, { type: 'compaction/end' }])
    expect(session.surface.replaceGeneration).toBe(1)
  })

  it('admits the step after a committed compaction even if reporting fails', async () => {
    const { ctx, step, session, next } = await fixture()
    vi.spyOn(ctx.logger, 'info').mockImplementation(() => { throw new Error('logger unavailable') })
    await step()
    expect(next).toHaveBeenCalledTimes(1)
    expect(session.surface.replaceGeneration).toBe(1)
    const events = await markers(session)
    expect(events).toHaveLength(2)
    expect(events[1]?.data).not.toHaveProperty('error')
  })

  it('records residual pressure separately from the successful region', async () => {
    const { step, session } = await fixture()
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'unanswered '.repeat(400) }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await step()
    const events = await markers(session)
    expect(events).toHaveLength(4)
    expect(events[1]?.data).not.toHaveProperty('error')
    expect(events[3]?.data).toHaveProperty('error', expect.stringContaining('still above threshold'))
    expect(events[1]?.data.compactionId).not.toBe(events[3]?.data.compactionId)
  })

  it('leaves a paused route alone across a fitting probe, rejection and a successful switch compaction', async () => {
    const { step, engine, session, info } = await fixture({ maxPressureFailures: 1 })
    info.mockRejectedValueOnce(new Error('offline'))
    await step()
    info.mockResolvedValueOnce({
      provider: switched.provider, id: switched.model, name: switched.model, context: { contextWindow: 80_000 },
    })
    await step(switched)
    await step()
    expect(info).toHaveBeenCalledTimes(2)
    info.mockRejectedValueOnce(new Error('destination unavailable'))
    await expect(step(switched)).rejects.toMatchObject({ code: 'MODEL_SWITCH_COMPACTION_FAILED' })
    expect(await markers(session)).toHaveLength(2)
    await step(switched)
    expect(session.surface.replaceGeneration).toBe(1)
    await step()
    expect(info).toHaveBeenCalledTimes(4)
    session.append('request/header', { header: { config: switched }, reason: 'change' })
    await step(switched)
    expect(info).toHaveBeenCalledTimes(5)
    expect(engine.config.maxPressureFailures).toBe(1)
  })

  it('resumes pressure after a committed round trip through a model below threshold', async () => {
    const { ctx, engine, info } = await fixture({ maxPressureFailures: 1 })
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('committed-route') })
    history(session, 1)
    session.append('turn/start', { turn: 2 })
    const owner = ownerOf(session)
    const check = () => engine.compactIfNeeded(owner, 'pressure', signal)
    info.mockRejectedValueOnce(new Error('offline'))
    await expect(check()).rejects.toThrow('offline')
    session.append('request/header', { header: { config: { ...route, maxTokens: 32 } }, reason: 'change' })
    await expect(check()).resolves.toBeNull()
    expect(info).toHaveBeenCalledTimes(1)
    session.append('request/header', { header: { config: switched }, reason: 'change' })
    info.mockResolvedValueOnce({
      provider: switched.provider, id: switched.model, name: switched.model, context: { contextWindow: 80_000 },
    })
    await expect(check()).resolves.toBeNull()
    session.append('request/header', { header: { config: route }, reason: 'change' })
    await expect(check()).resolves.not.toBeNull()
    expect(info).toHaveBeenCalledTimes(3)
  })

  it('separates pause and warning state when slash-joined route labels coincide', async () => {
    const { session, step, info, warnings } = await fixture({ maxPressureFailures: 1 })
    const left = { provider: 'a/b', model: 'c' }
    const right = { provider: 'a', model: 'b/c' }
    for (const target of [left, right]) {
      session.append('request/header', { header: { config: target }, reason: 'change' })
      info.mockResolvedValueOnce({ provider: target.provider, id: target.model, name: target.model })
      await step(target)
    }
    expect(warnings).toHaveBeenCalledTimes(2)
    session.append('request/header', { header: { config: left }, reason: 'change' })
    info.mockRejectedValueOnce(new Error('offline'))
    await step(left)
    await step(left)
    expect(info).toHaveBeenCalledTimes(3)
    session.append('request/header', { header: { config: right }, reason: 'change' })
    await step(right)
    expect(info).toHaveBeenCalledTimes(4)
    expect(session.surface.replaceGeneration).toBe(1)
  })

  it.each(['meter', 'range', 'abort'])('delegates a failed lowered-cap %s preflight without spending a retry', async (failure) => {
    const { ctx, session, finish, delegate, warnings } = await fixture({ maxOverflowRetries: 1 })
    const controller = new AbortController()
    const measured = ctx.tokenMeter.measure(session)
    vi.spyOn(ctx.tokenMeter, 'measure').mockImplementationOnce(() => {
      if (failure === 'range') return { ...measured, nodes: measured.nodes.slice(1) }
      if (failure === 'abort') controller.abort()
      throw new Error('meter unavailable')
    })
    const cut: FinishReason = { kind: 'max-tokens', maxTokens: 1_024 }
    await expect(finish(cut, controller.signal)).resolves.toBeUndefined()
    expect(delegate).toHaveBeenCalledTimes(1)
    expect(await markers(session)).toHaveLength(failure === 'abort' ? 0 : 2)
    expect(warnings).toHaveBeenCalledTimes(failure === 'abort' ? 0 : 1)
    expect((await finish(cut))?.kind).toBe('retry')
    await expect(finish(cut)).resolves.toBeUndefined()
    expect(delegate).toHaveBeenCalledTimes(2)
  })

  it('delegates unsuccessful overflow once and defers a lowered-cap failure to beforeResend', async () => {
    const { finish, session, engine, delegate } = await fixture()
    vi.spyOn(engine, 'compactIfNeeded').mockRejectedValue('recovery failed')
    await expect(finish()).resolves.toBeUndefined()
    expect(delegate).toHaveBeenCalledTimes(1)
    const cut = await finish({ kind: 'max-tokens', maxTokens: 12 })
    expect(cut?.kind).toBe('retry')
    expect(await markers(session)).toHaveLength(2)
    await cut?.beforeResend?.()
    const events = await markers(session)
    expect(events).toHaveLength(4)
    for (const index of [1, 3]) {
      expect(events[index]?.data).toMatchObject({ error: 'automatic compaction (context overflow recovery) failed: recovery failed' })
    }
    expect(delegate).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('retries only live overflow after durable pruning and a meter failure (cancelled %s)', async (abort) => {
    const { ctx, session, finish, delegate } = await fixture()
    const controller = new AbortController()
    const pruner = new ToolResultPruner(ctx, { thresholdChars: 100, headChars: 10, tailChars: 10 })
    const prune = vi.spyOn(pruner, 'pruneSession')
    const callId = brandString<ToolCallId>('read')
    session.append('step/start', { turn: 2, step: 1 })
    session.append('assistant/message', {
      turn: 2, step: 1, stream: [],
      message: createMessage({
        role: 'assistant', source: { kind: 'model', ...route },
        content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }],
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 2, step: 1, callId, name: 'read', arguments: '{}' })
    session.append('tool/result', {
      turn: 2, step: 1,
      message: createToolResultMessage({ callId, content: [{ type: 'text', text: 'x'.repeat(300) }], isError: false }),
    }, { surfaceOp: 'append' })
    vi.spyOn(ctx.tokenMeter, 'measure').mockImplementationOnce(() => {
      if (abort) controller.abort()
      throw new Error('meter unavailable')
    })
    const decision = await finish(overflow, controller.signal)
    expect(prune).toHaveBeenCalledWith(session, 'context-overflow')
    expect(session.surface.replaceGeneration).toBe(1)
    expect(decision?.kind === 'retry').toBe(!abort)
    expect(delegate).toHaveBeenCalledTimes(abort ? 1 : 0)
    expect(await markers(session)).toHaveLength(abort ? 0 : 2)
  })

  it('leaves no failure markers for a no-progress skip or disabled automation', async () => {
    const { session, finish, delegate, engine } = await fixture()
    vi.spyOn(engine, 'compactIfNeeded').mockResolvedValue(null)
    await expect(finish()).resolves.toBeUndefined()
    expect(delegate).toHaveBeenCalledTimes(1)
    expect(await markers(session)).toEqual([])
    const disabled = await fixture({ auto: false })
    await disabled.step()
    expect(disabled.info).not.toHaveBeenCalled()
    expect(await markers(disabled.session)).toEqual([])
  })
})
