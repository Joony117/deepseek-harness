/** Request and replacement boundaries on routes that opt in to an append-only cache. */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import BasicCompactionEngine, { type BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import { resolveConfig, resolveTargetPolicy, resolveCompactSpec } from '@deepseek-ai/dsh-compaction-basic/src/config.ts'
import { fittedOutputCap } from '@deepseek-ai/dsh-compaction-basic/src/output-cap.ts'
import { summaryReservationTokens } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import ToolResultPruner, { PRUNE_MARKER } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import LlmRuntime, {
  CONTEXT_WINDOW_EXCEEDED_CODE, createDeveloperMessage, createMessage, createSystemMessage, createToolResultMessage, createUserMessage,
  LlmAdapter, type ContentBlock, type GenerateOptions, type ImageBlock, type LlmResolvedModelInfo, type StreamChunk, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { estimateContent, ROLE_OVERHEAD } from '@deepseek-ai/dsh-token-meter/estimate'

const route = { provider: 'local', model: 'chat' }
const other = { provider: 'backup', model: 'chat' }
const tools = [{ name: 'read', description: 'Read a file', parameters: { type: 'object' } }]
const signal = new AbortController().signal
const minimum = 300
const limits = { thresholdChars: 100, headChars: 20, tailChars: 20 }

class Adapter extends LlmAdapter {
  window = 20_000
  declareCache = false
  onRequest?: () => void
  readonly calls: GenerateOptions[] = []
  readonly replies: Array<'tool' | 'size' | 'provider' | 'ok'> = []

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return {
      provider, id: model, name: model, context: { contextWindow: this.window },
      ...this.declareCache ? { promptCache: 'append-only' as const } : {},
    }
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    this.onRequest?.()
    const reply = this.replies.shift()
    if (reply === 'size' || reply === 'provider') {
      const code = reply === 'size' ? CONTEXT_WINDOW_EXCEEDED_CODE : 'PROVIDER'
      yield { type: 'finish', reason: { kind: 'error', failure: { code, message: 'request rejected' } } }
      return
    }
    if (reply === 'tool') {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: {
        type: 'tool-call', id: brandString<ToolCallId>('discarded'), name: 'read', arguments: '{}',
      } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '## Primary Request and Intent\nCheck the documents.' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function appendRead(session: Session, turn: number, result?: 'tool-image' | 'tool-text'): void {
  const callId = brandString<ToolCallId>(`read-${turn}`)
  const content: ContentBlock[] = [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }]
  if (result === 'tool-text') content.unshift({ type: 'text', text: 'Checking the file.' })
  session.append('assistant/message', {
    turn, step: 1, stream: [],
    message: createMessage({
      role: 'assistant', source: { kind: 'model', ...route }, content,
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step: 1, callId, name: 'read', arguments: '{}' })
  session.append('tool/result', {
    turn, step: 1,
    message: createToolResultMessage({
      callId, isError: false,
      content: result === 'tool-image' ? [{
        type: 'image', attachment: {
          attachmentId: brandString<ImageBlock['attachment']['attachmentId']>(`sha256:${'b'.repeat(64)}`),
          mediaType: 'image/png', bytes: 12, width: 5, height: 5,
        },
      }] : [{ type: 'text', text: `${'a'.repeat(500)}MIDDLE-${turn}${'b'.repeat(500)}` }],
    }),
  }, { surfaceOp: 'append' })
}

async function fixture(
  config: BasicCompactionConfig = {},
  declared = false,
  tail: 'text' | 'developer' | 'reasoning' | 'reasoning-blank' | 'reasoning-text' | 'tool-image' | 'tool-text' | 'adjacent' = 'text',
) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TokenMeter)
  const adapter = new Adapter()
  adapter.declareCache = declared
  ctx.llm.registerAdapter([route.provider, other.provider], adapter)
  const pruner = new ToolResultPruner(ctx, limits)
  const session: Session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('append-pressure') })
  for (let turn = 1; turn <= 4; turn++) {
    session.append('turn/start', { turn })
    if (turn === 1) {
      session.append('system/message', { turn, step: 1, message: createSystemMessage('System instructions.') }, { surfaceOp: 'append' })
    }
    const text = turn === 4 ? 'Retained question.' : `Question ${turn}. ${'old history '.repeat(350)}`
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    if (turn === 4 && tail === 'adjacent') {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Retained follow-up.' }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) session.append('request/header', { header: { config: route, tools }, reason: 'initial' })
    if (turn === 4 && tail === 'developer') {
      const added = { name: 'inspect', description: 'Inspect', parameters: { type: 'object' } }
      const header = session.append('request/header', { header: { config: route, tools: [...tools, added] }, reason: 'change' })
      session.append('developer/message', {
        turn, step: 1, headerSeq: header.seq,
        message: createDeveloperMessage({
          source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: added.name }],
        }),
      }, { surfaceOp: 'append' })
    }
    const retainedRead = turn === 4 && (tail === 'tool-image' || tail === 'tool-text')
    const reads = turn === 2 || retainedRead
    if (reads) {
      appendRead(session, turn, retainedRead ? tail : undefined)
      session.append('step/end', { turn, step: 1 })
      session.append('step/start', { turn, step: 2 })
    }
    const step = reads ? 2 : 1
    const textReply = turn === 4 ? 'Retained answer. '.repeat(50) : `Answer ${turn}.`
    const content: ContentBlock[] = [{ type: 'text', text: textReply }]
    if (tail === 'reasoning-text' && turn >= 3) content.unshift({ type: 'reasoning', text: 'Considering the question.' })
    if (turn === 4 && (tail === 'reasoning' || tail === 'reasoning-blank')) {
      content[0] = { type: 'reasoning', text: textReply }
      if (tail === 'reasoning-blank') content.push({ type: 'text', text: '   ' })
    }
    session.append('assistant/message', {
      turn, step, stream: [],
      message: createMessage({
        role: 'assistant', source: { kind: 'model', ...route }, content,
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  session.append('turn/start', { turn: 5 })
  const engine = new BasicCompactionEngine(ctx, {
    auto: false, thresholdRatio: 0.1, headroomTokens: 0, maxTokens: 4_096, minSummaryTokens: minimum,
    retainTail: true, retainTokens: 1, summaryToolResultLimits: limits, ...config,
  })
  const owner = { session, options: route, model: { current: () => route } } as Agent
  const pressure = (agent = owner) => engine.compactIfNeeded(agent, 'pressure', signal)
  return {
    ctx, session, engine, adapter, owner, pruner, pressure, original: session.deriveMessages(),
    nodes: [...session.surface.nodes], total: ctx.tokenMeter.measure(session).totalTokens,
  }
}

describe('step pressure on an append-only route', () => {
  it('resolves exact overrides and keeps the RC1 pressure line and output floor on small windows', () => {
    const config = resolveConfig({
      appendOnly: true,
      modelPolicies: [{ ...route, appendOnly: false, thresholdRatio: 0.8, headroomTokens: 500, maxTokens: 200 }],
    })
    const policy = resolveTargetPolicy(config, route)
    expect(resolveCompactSpec(policy, 4_000, 2_000)).toMatchObject({
      thresholdTokens: 3_200, minSummaryTokens: 200, appendOnly: false,
    })
    expect(resolveTargetPolicy(config, other).appendOnly).toBe(true)
    expect(resolveTargetPolicy(resolveConfig(), route).appendOnly).toBe(false)
    // @ts-expect-error A string in raw configuration must fail before policy resolution.
    expect(() => resolveConfig({ appendOnly: 'true' })).toThrow(/appendOnly.*boolean/)
    // @ts-expect-error The same validation applies to raw model overrides.
    expect(() => resolveConfig({ modelPolicies: [{ ...route, appendOnly: 1 }] })).toThrow(/appendOnly.*boolean/)
  })

  it.each([
    { name: 'policy', policy: true, declared: false, expanded: true },
    { name: 'declaration', policy: false, declared: true, expanded: true },
    { name: 'ordinary route', policy: false, declared: false, expanded: false },
  ])('prices the original surface and preserves one retained tail for $name', async ({ policy, declared, expanded }) => {
    const { ctx, adapter, pressure, original, nodes, session, total, pruner } = await fixture({ appendOnly: policy }, declared)
    const prune = vi.spyOn(pruner, 'pruneSession')
    const result = await pressure()
    expect(adapter.calls).toHaveLength(1)
    const request = adapter.calls[0]
    expect(request?.messages.slice(0, -1)).toEqual(expanded ? original : original.slice(0, -2))
    expect(request?.tools).toEqual(tools)
    expect(JSON.stringify(request?.messages.at(-1)).includes('last 2 messages')).toBe(expanded)
    expect(result?.shadowedSeqs).toEqual(nodes.slice(1, -2))
    expect(session.deriveMessages().slice(-2)).toEqual(original.slice(-2))
    expect(JSON.stringify(session.deriveMessages()[1])).not.toContain('Retained answer')
    expect(ctx.tokenMeter.measure(session).totalTokens).toBeLessThan(total)
    expect(prune).not.toHaveBeenCalled()
  })

  it('expands replies with reasoning and visible text at the replacement boundary and in the retained tail', async () => {
    const { adapter, pressure, original, nodes, session } = await fixture({ appendOnly: true }, false, 'reasoning-text')
    const result = await pressure()
    expect(adapter.calls).toHaveLength(1)
    expect(adapter.calls[0]?.messages.slice(0, -1)).toEqual(original)
    expect(JSON.stringify(adapter.calls[0]?.messages.at(-1))).toContain('last 2 messages')
    expect(result?.shadowedSeqs).toEqual(nodes.slice(1, -2))
    expect(session.deriveMessages().slice(-2)).toEqual(original.slice(-2))
    const summary = (await session.readEvents()).find(event => event.type === 'compaction/summary')
    expect(summary?.data).toMatchObject({ llmStreamCall: true, contextOnlySeqs: nodes.slice(-2) })
  })

  it.each(['developer', 'reasoning', 'reasoning-blank', 'tool-image', 'tool-text', 'adjacent'] as const)(
    'keeps a %s tail out of an ambiguous scope without losing the replaced answer', async (tail) => {
      const retainTokens = tail === 'tool-image' || tail === 'tool-text' ? 250 : 1
      const { adapter, pressure, original, nodes, session } = await fixture({ appendOnly: true, retainTokens }, false, tail)
      adapter.replies.push('tool', 'ok')
      const result = await pressure()
      const end = original.findIndex(message => message.content.some(block => block.type === 'text' && block.text === 'Answer 3.'))
      expect(end).toBeGreaterThan(0)
      expect(result?.shadowedSeqs).toEqual(nodes.slice(1, end + 1))
      expect(adapter.calls).toHaveLength(2)
      for (const call of adapter.calls) {
        expect(call.messages.slice(0, -1)).toEqual(original.slice(0, end + 1))
        expect(JSON.stringify(call.messages)).not.toContain('will remain verbatim')
      }
      expect(session.deriveMessages().slice(2)).toEqual(original.slice(end + 1))
      const summary = (await session.readEvents()).find(event => event.type === 'compaction/summary')
      expect(summary?.data).not.toHaveProperty('contextOnlySeqs')
    },
  )

  it.each([true, false])('rebuilds the accepted pressure prompt with expansion %s regardless of live cache policy', async (expanded) => {
    const live = await fixture({}, true)
    if (!expanded) live.adapter.replies.push('size')
    live.adapter.replies.push('tool', 'ok')
    const result = await live.pressure()
    const summary = (await live.session.readEvents()).find(event => event.type === 'compaction/summary')
    if (summary?.data.llmStreamCall !== true) throw new Error('expected the accepted stream')
    expect(summary.data.contextOnlySeqs).toEqual(expanded ? live.nodes.slice(-2) : undefined)
    expect(result?.shadowedSeqs).toEqual(live.nodes.slice(1, -2))
    const replay = await fixture({ appendOnly: !expanded })
    const recorded = summary.data.contextOnlySeqs ?? []
    replay.ctx.on('compaction/summary-context', () => recorded)
    replay.adapter.replies.push('tool', 'ok')
    const restored = await replay.pressure()
    expect(restored?.shadowedSeqs).toEqual(result?.shadowedSeqs)
    const prompts = (calls: GenerateOptions[]) => calls.map(call => call.messages.map(({ role, content }) => ({ role, content })))
    expect(prompts(replay.adapter.calls)).toEqual(prompts(live.adapter.calls.slice(-2)))
  })

  it('reserves the scope, instruction and retry nudge once at the exact output floor', async () => {
    const sample = await fixture({ appendOnly: true })
    await sample.pressure()
    const scope = sample.adapter.calls[0]?.messages.at(-1)?.content[0]
    if (scope?.type !== 'text') throw new Error('expected the retained-message instruction')
    const prefix = sample.total + estimateContent([scope]) + ROLE_OVERHEAD
    const exact = prefix + summaryReservationTokens() + 400
    expect(fittedOutputCap(4_096, exact, prefix + summaryReservationTokens())).toBe(minimum)
    for (const window of [exact, exact - 1]) {
      const { pressure, original, adapter } = await fixture({ appendOnly: true, thresholdRatio: 0.6 })
      adapter.window = window
      adapter.replies.push('tool', 'ok')
      await pressure()
      expect(adapter.calls).toHaveLength(2)
      const [first, second] = adapter.calls
      const expected = window === exact ? original : original.slice(0, -2)
      expect(first?.messages.slice(0, -1)).toEqual(expected)
      expect(second?.messages.slice(0, -1)).toEqual(expected)
      expect(second?.messages.at(-1)?.content).toHaveLength((first?.messages.at(-1)?.content.length ?? 0) + 1)
      expect(second?.maxTokens).toBe(first?.maxTokens)
      if (window === exact) expect(first?.maxTokens).toBe(minimum)
      else expect(first?.maxTokens).toBeGreaterThan(minimum)
    }
  })

  it('falls back to the selected region once, then preserves shortened and omitted inputs', async () => {
    const { adapter, original, pressure, session, nodes } = await fixture({ appendOnly: true })
    adapter.replies.push('size', 'size', 'size', 'ok')
    const result = await pressure()
    expect(adapter.calls).toHaveLength(4)
    const prefixes = adapter.calls.map(call => call.messages.slice(0, -1))
    expect(prefixes[0]).toEqual(original)
    expect(prefixes[1]).toEqual(original.slice(0, -2))
    expect(JSON.stringify(prefixes[2])).toContain(PRUNE_MARKER.trim())
    expect(prefixes[3]?.length).toBeLessThan(prefixes[2]?.length ?? 0)
    for (const prefix of prefixes.slice(1)) expect(JSON.stringify(prefix)).not.toContain('Retained question')
    const summary = (await session.readEvents()).find(event => event.type === 'compaction/summary')
    expect(summary?.data.omittedSeqs?.length).toBeGreaterThan(0)
    expect(summary?.data).not.toHaveProperty('contextOnlySeqs')
    expect(result?.shadowedSeqs).toEqual(nodes.slice(1, -2))
    expect(session.deriveMessages().slice(-2)).toEqual(original.slice(-2))
  })

  it('revalidates a changed surface before recovering from a rejected full prefix', async () => {
    const { adapter, session, pressure } = await fixture({ appendOnly: true })
    adapter.replies.push('size')
    adapter.onRequest = () => {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Later input.' }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }
    await expect(pressure()).rejects.toThrow(/surface changed/)
    expect(adapter.calls).toHaveLength(1)
    expect(session.surface.replaceGeneration).toBe(0)
  })

  it.each(['size', 'provider'] as const)('shares one content retry across a %s failure and recovery', async (failure) => {
    const { adapter, owner, original, session, pressure } = await fixture({ appendOnly: true })
    vi.stubEnv('DSH_LOCAL_ONLY', '0')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const selected = { ...owner, model: { current: () => other } } as Agent
    adapter.replies.push('tool', failure, 'tool')
    await expect(pressure(selected)).rejects.toThrow(/no text summary/)
    expect(adapter.calls).toHaveLength(3)
    expect(adapter.calls[0]?.messages.slice(0, -1)).toEqual(original)
    expect(adapter.calls[2]?.messages.slice(0, -1)).toEqual(original.slice(0, -2))
    expect(adapter.calls[2]?.provider).toBe(failure === 'size' ? route.provider : other.provider)
    expect(session.surface.replaceGeneration).toBe(0)
  })

  it('keeps new tool output and the matching call out of the summary even on an opted-in route', async () => {
    const { session, pressure, adapter, pruner } = await fixture({ appendOnly: true })
    session.append('step/start', { turn: 5, step: 1 })
    appendRead(session, 5)
    session.append('step/end', { turn: 5, step: 1 })
    const pending = session.deriveMessages().slice(-2)
    const prune = vi.spyOn(pruner, 'pruneSession')
    await pressure()
    expect(JSON.stringify(adapter.calls[0]?.messages)).not.toContain('MIDDLE-5')
    expect(JSON.stringify(adapter.calls[0]?.messages)).toContain('MIDDLE-2')
    expect(prune).not.toHaveBeenCalled()
    expect(session.deriveMessages().slice(-2)).toEqual(pending)
  })

  it('does not expand unanswered input, an explicit summarizer, or a different last answering route', async () => {
    const prompt = await fixture({ appendOnly: true })
    prompt.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'New request.' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await prompt.pressure()
    expect(JSON.stringify(prompt.adapter.calls[0]?.messages)).not.toContain('New request.')
    const explicit = await fixture({ appendOnly: true, summarizationProvider: other.provider, summarizationModel: other.model })
    await explicit.pressure()
    expect(explicit.adapter.calls[0]?.provider).toBe(other.provider)
    expect(explicit.adapter.calls[0]?.messages.slice(0, -1)).toEqual(explicit.original.slice(0, -2))
    const different = await fixture({ appendOnly: true })
    different.session.append('request/header', { header: { config: other, tools }, reason: 'change' })
    await different.pressure()
    expect(different.adapter.calls[0]?.provider).toBe(route.provider)
    expect(different.adapter.calls[0]?.messages.slice(0, -1)).toEqual(different.original.slice(0, -2))
  })

  it('keeps explicit ranges scoped and prices earlier quoted history as part of the next prefix', async () => {
    const { adapter, engine, owner, session, nodes, pressure } = await fixture({
      appendOnly: true, modelPolicies: [{ ...other, retainTail: false, quoteTokens: 80 }],
    })
    const start = nodes[1]
    const end = nodes[2]
    if (start === undefined || end === undefined) throw new Error('expected a complete first turn')
    session.append('request/header', { header: { config: other, tools }, reason: 'change' })
    await engine.compactRegion(start, end, owner, signal)
    expect(adapter.calls[0]?.messages).toHaveLength(4)
    session.append('request/header', { header: { config: route, tools }, reason: 'change' })
    const prefix = session.deriveMessages()
    expect(JSON.stringify(prefix[1])).toContain('<recent-messages>')
    await pressure()
    expect(adapter.calls[1]?.messages.slice(0, -1)).toEqual(prefix)
    expect(adapter.calls[1]?.messages.filter(message => message.source?.kind === 'compact-checkpoint')).toHaveLength(1)
  })
})
