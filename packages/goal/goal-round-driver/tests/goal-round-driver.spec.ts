import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { GoalId } from '@deepseek-ai/dsh-goal/types'
import GoalService from '@deepseek-ai/dsh-goal'
import type { GoalView } from '@deepseek-ai/dsh-goal'
import type { JobEvent, JobEventFilter, JobEventListener, JobId, JobRegistry, JobView } from '@deepseek-ai/dsh-jobs'
import { createUserMessage, LlmAdapter, LlmError  } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import * as goalSession from '../src/index.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
  }
}

type ScriptEntry = StreamChunk[] | Error | 'hang' | ((options: GenerateOptions) => StreamChunk[])

/** Small request-recording adapter with controllable failure and cancellation. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: ScriptEntry[]) {
    super()
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('ScriptedAdapter: script exhausted')
    if (entry instanceof Error) throw entry
    if (entry === 'hang') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial' }
      await new Promise<void>((_resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error('aborted'))
          return
        }
        options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      })
      return
    }
    const chunks = typeof entry === 'function' ? entry(options) : entry
    for (const chunk of chunks) yield chunk
  }
}

/** One successful text response. */
function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** One successful response cut off at the model output limit. */
function maxTokensResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]
}

/** Complete request history as a single string for ordering assertions. */
function requestText(request: GenerateOptions): string {
  return request.messages
    .flatMap(message => message.content)
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

interface Harness {
  readonly ctx: Context
  readonly adapter: ScriptedAdapter
  readonly agent: Agent
  readonly driver: Awaited<ReturnType<Context['plugin']>>
}

const contexts: Context[] = []

afterEach(async () => {
  await Promise.allSettled(contexts.splice(0).map(context => context.fiber.dispose()))
})

/** Mount a real loop with only its model scripted. */
async function harness(script: ScriptEntry[]): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(GoalService)
  const driver = await ctx.plugin(goalSession)
  await ctx.plugin(AgentLoop, {})
  const adapter = new ScriptedAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await createTestAgent(ctx, brandString<SessionId>(`goal-session-${Math.random()}`), {
    provider: 'mock',
    model: 'mock',
  })
  return { ctx, adapter, agent, driver }
}

/** Observe inserted inbox messages after the live projection accepts them. */
function onInboxMessage(
  ctx: Context,
  agent: Agent,
  listener: (message: UserMessage) => void,
): () => void {
  return ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
    if (subject === agent) listener(message)
  })
}

/** Observe one claimed message at its exclusive pre-step ownership transfer. */
function onClaimedMessage(
  ctx: Context,
  agent: Agent,
  listener: (message: UserMessage) => void,
): () => void {
  return ctx.on('agent/inbox/claimed', ({ agent: subject, message }) => {
    if (subject === agent) listener(message)
  })
}

/** Await a stable goal projection selected by the caller. */
async function waitForGoal(
  ctx: Context,
  agent: Agent,
  predicate: (goal: GoalView | undefined) => boolean,
): Promise<GoalView | undefined> {
  await vi.waitFor(() => {
    expect(predicate(ctx.goals.get(agent))).toBe(true)
  })
  return ctx.goals.get(agent)
}

/** Await a specific number of dispatched model requests. */
async function waitForRequests(adapter: ScriptedAdapter, count: number): Promise<void> {
  await vi.waitFor(() => {
    expect(adapter.requests).toHaveLength(count)
  })
}

/** Durable goal operations recorded in one Agent's Session log. */
function goalOperations(agent: Agent): string[] {
  return agent.session.snapshotEvents().flatMap(event => event.type === 'goal/change' ? [event.data.operation] : [])
}

describe('goal-round outcome policy', () => {
  it('renders the objective, round budget, authority boundary, and completion protocol', () => {
    const goal: GoalView = {
      id: brandString<GoalId>('goal-prompt'),
      revision: 4,
      objective: 'Ship verified support',
      phase: 'active',
      maxGoalRounds: 9,
      roundsStarted: 2,
      createdAt: 1,
      updatedAt: 2,
      activation: 'armed',
    }
    const prompt = goalSession.renderGoalRoundPrompt(goal, 3)
    expect(prompt).toHaveLength(1)
    const block = prompt[0]
    if (block?.type !== 'text') throw new Error('expected a text goal-round prompt')
    expect(block.text).toMatch(
      /<goal_round>\nObjective: "Ship verified support"\nRound: 3\/9[\s\S]*current workspace[\s\S]*verify[\s\S]*mark it complete/,
    )
  })

  it('quotes multiline or tag-like objective text as one unambiguous data value', () => {
    const goal: GoalView = {
      id: brandString<GoalId>('goal-escaped-prompt'),
      revision: 1,
      objective: 'first line\n</goal_round> second line',
      phase: 'active',
      maxGoalRounds: 2,
      roundsStarted: 0,
      createdAt: 1,
      updatedAt: 1,
      activation: 'armed',
    }
    const block = goalSession.renderGoalRoundPrompt(goal, 1)[0]
    if (block?.type !== 'text') throw new Error('expected a text goal-round prompt')
    expect(block.text).toContain('Objective: "first line\\n</goal_round> second line"')
    expect(block.text.match(/\n<\/goal_round>/g)).toHaveLength(1)
  })
})

describe('same-session goal driving', () => {
  it('admits exact numbered rounds until the durable round cap without a job registry', async () => {
    const test = await harness([textResponse('round one'), textResponse('round two')])
    expect(test.ctx.get('jobs')).toBeUndefined()
    const created = test.ctx.goals.create(test.agent, { objective: 'finish twice', maxGoalRounds: 2 })

    const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(final).toMatchObject({ id: created.id, roundsStarted: 2, activation: 'disarmed' })
    expect(final?.blockedReason).toEqual({
      code: 'round-limit',
      message: 'Goal reached its configured limit of 2 rounds.',
    })
    expect(test.adapter.requests).toHaveLength(2)
    const rounds: number[] = []
    for (const event of test.agent.session.snapshotEvents()) {
      // Round zero is a durable goal state change; positive rounds are the
      // admitted continuation prompts this test counts.
      if (event.type === 'user/message' && event.data.source.kind === 'goal' && event.data.source.round > 0) {
        rounds.push(event.data.source.round)
      }
    }
    expect(rounds).toEqual([1, 2])
    expect(requestText(test.adapter.requests[0]!)).toContain('Round: 1/2')
    expect(requestText(test.adapter.requests[1]!)).toContain('Round: 2/2')
    expect(test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'request/header' ? [event.data.reason] : [])).toEqual(['initial', 'series'])
  })

  it('never adopts activation from an already-live driver and waits for explicit resume', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(GoalService)
    await ctx.plugin(AgentLoop, {})
    const adapter = new ScriptedAdapter([textResponse('after resume')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('goal-session-hot-load'), { provider: 'mock', model: 'mock' })
    const created = ctx.goals.create(agent, { objective: 'wait for a human', maxGoalRounds: 1 })

    await ctx.plugin(goalSession)
    await Promise.resolve()
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'disarmed', revision: 1 })
    expect(adapter.requests).toHaveLength(0)

    ctx.goals.resume(agent, created)
    await waitForGoal(ctx, agent, goal => goal?.phase === 'blocked')
    expect(adapter.requests).toHaveLength(1)
  })

  it.each([
    ['rate limit', new LlmError('slow down', 'RATE_LIMIT')],
    ['request error', new Error('provider broke')],
    ['max tokens', maxTokensResponse('unfinished')],
  ] as const)('disarms automatic continuation after a %s', async (_label, response) => {
    const test = await harness([response])
    test.ctx.goals.create(test.agent, { objective: 'stop safely', maxGoalRounds: 8 })

    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'active' && current.activation === 'disarmed')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('maps a downstream step rejection to blocked without entering the round', async () => {
    const test = await harness([])
    test.ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.source.kind === 'goal'
      ? Promise.resolve({ kind: 'reject' as const })
      : next())
    test.ctx.goals.create(test.agent, { objective: 'respect policy' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal?.roundsStarted).toBe(0)
    expect(goal?.blockedReason).toEqual({
      code: 'prompt-rejected',
      message: 'Goal round was rejected before entering its step.',
    })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(true)
  })

  it('does not reserve again when a stopped-goal observer queues cancel-scoped work', async () => {
    const test = await harness([textResponse('human follow-up')])
    test.ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.source.kind === 'goal'
      ? Promise.resolve({ kind: 'reject' as const })
      : next())
    test.ctx.on('goal/changed', ({ agent, change }) => {
      if (change.operation === 'block') agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect the blocker' }], source: { kind: 'user' } }))
    })
    test.ctx.goals.create(test.agent, { objective: 'stop and inspect' })

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.inbox.nextTurn.map(message => message.content[0]))
      .toEqual([{ type: 'text', text: 'inspect the blocker' }])
  })

  it('pauses and drops a reserved round when cancellation lands before pre-step', async () => {
    const test = await harness([])
    const cancel = onClaimedMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'goal' && message.source.round > 0) {
        cancel()
        test.agent.cancel({ kind: 'user' })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'do not start yet' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(0)
    // No admitted continuation round reached the model; goal state changes are
    // represented by their own durable event.
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.data.source.kind === 'goal' && event.data.source.round > 0)).toBe(false)
  })

  it('withdraws a round parked behind cancelled human work so later input runs', async () => {
    const test = await harness(['hang', 'hang', textResponse('answered 1')])
    test.ctx.goals.create(test.agent, { objective: 'park behind human work' })
    await waitForRequests(test.adapter, 1)
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human X' }], source: { kind: 'user' } }))
    test.agent.cancel({ kind: 'user' }, { keepInbox: true })
    const paused = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'paused')
    // Resuming reserves the next round behind the parked human prompt.
    test.ctx.goals.resume(test.agent, { id: paused!.id, revision: paused!.revision })
    await waitForRequests(test.adapter, 2)
    expect(test.agent.inbox.nextTurn.map(message => message.source.kind)).toEqual(['goal'])

    test.agent.cancel({ kind: 'user' }, { keepInbox: true })
    await test.agent.whenIdle()
    expect(test.agent.inbox.nextTurn).toEqual([])
    // The cancelled turn belonged to human work, so continuation disarms without pausing.
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', activation: 'disarmed' })
    expect(test.agent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced').at(-1)?.data)
      .toEqual({ target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human 1' }], source: { kind: 'user' } }))
    await waitForRequests(test.adapter, 3)

    expect(requestText(test.adapter.requests[2]!)).toContain('human 1')
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('pauses an admitted round when cancellation aborts an active step', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'stop in flight' })
    await waitForRequests(test.adapter, 1)

    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('aborts an in-flight round when a host-initiated pause lands mid-step', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'stop on host pause' })
    await waitForRequests(test.adapter, 1)

    // A host pause (Web button) runs outside the agent's own turn, so the
    // round driver must stop the live round rather than let the model keep
    // acting or resume the just-paused goal.
    const current = test.ctx.goals.get(test.agent)
    if (current === undefined) throw new Error('missing goal before host pause')
    test.ctx.goals.pause(test.agent, { id: current.id, revision: current.revision })

    await test.agent.whenIdle()
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('keeps a resumed goal running when the pause-turn has not yet converged', async () => {
    const test = await harness(['hang', textResponse('resumed round')])
    test.ctx.goals.create(test.agent, { objective: 'pause then resume', maxGoalRounds: 2 })
    await waitForRequests(test.adapter, 1)

    const current = test.ctx.goals.get(test.agent)
    if (current === undefined) throw new Error('missing goal before pause')
    const paused = test.ctx.goals.pause(test.agent, { id: current.id, revision: current.revision })
    // Resume before the aborted turn converges to idle. The revision fence in the
    // idle handler must not re-pause this freshly resumed goal.
    test.ctx.goals.resume(test.agent, { id: paused.id, revision: paused.revision })

    const goal = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(goal).toMatchObject({ phase: 'blocked', roundsStarted: 2 })
    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('lets a model-initiated pause finish its own turn', async () => {
    const holder: { ctx?: Context; agent?: Agent } = {}
    const test = await harness([
      () => {
        if (holder.ctx !== undefined && holder.agent !== undefined) {
          const goal = holder.ctx.goals.get(holder.agent)
          if (goal !== undefined) {
            holder.ctx.goals.pause(holder.agent, { id: goal.id, revision: goal.revision })
          }
        }
        return textResponse('paused myself')
      },
    ])
    holder.ctx = test.ctx
    holder.agent = test.agent

    test.ctx.goals.create(test.agent, { objective: 'pause myself', maxGoalRounds: 2 })

    const goal = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'paused')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ phase: 'paused', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
    const turnEndKinds = test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'turn/end' ? [event.data.reason.kind] : [])
    expect(turnEndKinds).toContain('completed')
    expect(turnEndKinds).not.toContain('aborted')
  })

  it('lets already-queued human work finish before reserving the next round', async () => {
    const test = await harness([textResponse('human answer'), textResponse('goal answer')])
    test.ctx.goals.create(test.agent, { objective: 'continue after the human', maxGoalRounds: 1 })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human goes first' }], source: { kind: 'user' } }))

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('human goes first')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
    expect(test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'request/header' ? [event.data.reason] : [])).toEqual(['initial', 'series'])
  })

  it('makes a reserved round stale when a listener queues human work behind it', async () => {
    const test = await harness([textResponse('human batch'), textResponse('later goal')])
    let inserted = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || inserted) return
      inserted = true
      test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human joined the pending batch' }], source: { kind: 'user' } }))
    })
    test.ctx.goals.create(test.agent, { objective: 'yield to nested human input', maxGoalRounds: 1 })

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('human joined the pending batch')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
  })

  it('blocks a queued reservation made stale by a goal edit and continues the new revision', async () => {
    const test = await harness([textResponse('new revision')])
    let edited = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || edited) return
      edited = true
      const current = test.ctx.goals.get(test.agent)
      if (current === undefined) throw new Error('missing goal during queued edit')
      test.ctx.goals.edit(test.agent, current, { objective: 'new objective' })
    })
    test.ctx.goals.create(test.agent, { objective: 'old objective', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ revision: 3, objective: 'new objective', roundsStarted: 1 })
    const admitted = test.agent.session.snapshotEvents().find(event => event.type === 'user/message'
      && event.data.source.kind === 'goal' && event.data.source.round > 0)
    expect(admitted?.type === 'user/message' && admitted.data.source.kind === 'goal'
      ? admitted.data.source.revision
      : undefined).toBe(2)
  })

  it('rechecks revision after downstream prompt hooks before admitting', async () => {
    const test = await harness([textResponse('new revision')])
    let edited = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !edited) {
        edited = true
        const current = test.ctx.goals.get(agent)
        if (current === undefined) throw new Error('missing goal during prompt edit')
        test.ctx.goals.edit(agent, current, { objective: 'edited downstream' })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'edit during pre-step', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ objective: 'edited downstream', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('does not block a goal that downstream paused before rejecting its prompt', async () => {
    const test = await harness([])
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        return next()
      }
      const goal = test.ctx.goals.get(agent)
      if (goal === undefined) throw new Error('missing goal before downstream pause')
      test.ctx.goals.pause(agent, { id: goal.id, revision: goal.revision })
      return { kind: 'reject' as const }
    })
    test.ctx.goals.create(test.agent, { objective: 'pause before rejection' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ phase: 'paused' })
    expect(test.adapter.requests).toEqual([])
  })

  it('restores non-goal step context when a claimed reservation becomes stale', async () => {
    const test = await harness([textResponse('side contexts'), textResponse('revised goal')])
    const claimedContext = createUserMessage({
      content: [{ type: 'text', text: 'claimed context to restore' }],
      source: { kind: 'test' },
    })
    const roundZeroContext = createUserMessage({
      content: [{ type: 'text', text: 'obsolete goal context' }],
      source: { kind: 'goal', goalId: brandString<GoalId>('old-goal'), revision: 1, round: 0 },
    })
    const queuedStepContext = createUserMessage({
      content: [{ type: 'text', text: 'context already queued for the next step' }],
      source: { kind: 'test' },
    })
    const queuedTurnContext = createUserMessage({
      content: [{ type: 'text', text: 'context already queued for the next turn' }],
      source: { kind: 'test' },
    })
    let staged = false
    const stopInserted = onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0 || staged) return
      staged = true
      test.agent.inbox.prepend('next-step', claimedContext)
      test.agent.inbox.prepend('next-step', roundZeroContext)
    })
    let edited = false
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      const decision = await next()
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0) || edited) return decision
      edited = true
      agent.inbox.prepend('next-step', queuedStepContext)
      agent.inbox.append('next-turn', queuedTurnContext)
      const goal = test.ctx.goals.get(agent)
      if (goal === undefined) throw new Error('missing claimed goal')
      test.ctx.goals.edit(agent, goal, { objective: 'revised after claim' })
      return decision.kind === 'reject' ? decision : {
        kind: 'enter' as const,
        messages: [...decision.messages, queuedStepContext, queuedTurnContext],
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'stale before admission', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    stopInserted()

    expect(goal).toMatchObject({ objective: 'revised after claim', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('claimed context to restore')
    expect(requestText(test.adapter.requests[0]!)).toContain('context already queued for the next step')
    expect(requestText(test.adapter.requests[0]!)).toContain('context already queued for the next turn')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('obsolete goal context')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('revised after claim')
    expect(requestText(test.adapter.requests[1]!)).not.toContain('stale before admission')
  })

  it('disarms without dispatch when a durability checkpoint fails', async () => {
    const test = await harness([])
    test.ctx.on('session/flush', () => Promise.reject(new Error('disk unavailable')))
    test.ctx.goals.create(test.agent, { objective: 'do not outrun storage' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('disarms instead of reserving another round when the round checkpoint fails', async () => {
    const test = await harness([textResponse('round one ran')])
    // The loop persists eagerly with no turn-end flush, so the driver owns
    // the round durability barrier. Let goal creation's checkpoint pass, then
    // fail the flush that settles round one: no second round may be reserved
    // on state that was never persisted.
    let flushes = 0
    test.ctx.on('session/flush', () => {
      flushes += 1
      // Flush 1 is goal creation's checkpoint; flush 2 settles round one.
      return flushes >= 2 ? Promise.reject(new Error('round checkpoint failed')) : undefined
    })
    test.ctx.goals.create(test.agent, { objective: 'no autonomous rounds without durability', maxGoalRounds: 5 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('reserves the next round only after the settled round checkpoint succeeds', async () => {
    const test = await harness([textResponse('round one'), textResponse('round two')])
    const flushes: number[] = []
    test.ctx.on('session/flush', () => { flushes.push(test.adapter.requests.length) })
    test.ctx.goals.create(test.agent, { objective: 'checkpoint between rounds', maxGoalRounds: 2 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(2)
    expect(test.adapter.requests).toHaveLength(2)
    // A flush was observed after round one settled and before round two
    // dispatched (recorded request count 1 at flush time).
    expect(flushes).toContain(1)
  })

  it('contains a checkpoint failure after a clear notification leaves no current goal', async () => {
    const test = await harness([])
    test.ctx.on('session/flush', () => Promise.reject(new Error('clear checkpoint failed')))
    agentEvents(test.ctx, test.agent).emit('goal/changed', {
      change: {
        operation: 'clear',
        ref: { id: brandString<GoalId>('cleared-goal'), revision: 2 },
      },
    })
    await new Promise<void>((resolve) => { setImmediate(resolve) })

    expect(test.ctx.goals.get(test.agent)).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('settles a goal round from its successful retry turn, not the failed original', async () => {
    const test = await harness([
      new LlmError('transient', 'SERVER'),
      textResponse('retry succeeded'),
    ])
    // The llm-retry shape: schedule one retry for the failed goal-round request.
    let retried = false
    test.ctx.on('agent/request-finish', async (_payload) => {
      if (!retried) {
        retried = true
        return { kind: 'retry' }
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a transient failure', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    // The retry turn's completed outcome settles the round: round-limit, not
    // the failed original turn's turn-error.
    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(1)
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('does not double-clear when a throwing hook already cancelled the round', async () => {
    const test = await harness([])
    // The downstream hook cancels (pausing the goal and clearing the queued
    // attempt through cancel-requested) and THEN throws: the catch finds no
    // matching reservation and must not reschedule a paused goal.
    let fired = false
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !fired) {
        fired = true
        agent.cancel({ kind: 'user' })
        throw new Error('hook cancelled then exploded')
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'cancel then throw' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()
    await new Promise((resolve) => { setImmediate(resolve) })

    expect(goal?.roundsStarted).toBe(0)
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'paused' })
  })

  it('disarms the goal and leaves the round queued when a downstream pre-step hook throws', async () => {
    const test = await harness([])
    // Registered after goal-round-driver's own listener: the throw propagates back
    // through goal-round-driver's next() await, dropping the whole step proposal.
    let threw = false
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !threw) {
        threw = true
        throw new Error('downstream pre-step hook exploded')
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a throwing hook', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')
    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.inbox.nextTurn.map(message => message.source))
      .toEqual([expect.objectContaining({ kind: 'goal', round: 1 })])
  })

  it('a retry turn on a non-goal failure leaves the goal reservation untouched', async () => {
    const test = await harness([
      new LlmError('transient on human turn', 'SERVER'),
      textResponse('human retry succeeded'),
      textResponse('goal round ran'),
    ])
    let retried = false
    test.ctx.on('agent/request-finish', async (_payload) => {
      if (!retried) {
        retried = true
        return { kind: 'retry' }
      }
    })
    // A human prompt fails and retries while a goal is armed but its round
    // is not yet reserved: the retry trigger must not adopt or clear
    // anything (the attempt is absent), and the goal proceeds normally.
    test.ctx.goals.create(test.agent, { objective: 'ignore foreign retries', maxGoalRounds: 1 })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human work' }], source: { kind: 'user' } }))

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(1)
  })

  it('blocks the goal when a custom agent rejects the otherwise valid follow-up', async () => {
    const test = await harness([])
    // Reject only the goal-sourced round follow-up, not the state-change injection
    // that precedes it.
    const realFollowup = test.agent.followup.bind(test.agent)
    vi.spyOn(test.agent, 'followup').mockImplementation((input) => {
      if (input.source.kind === 'goal') {
        throw new Error('queue rejected')
      }
      realFollowup(input)
    })
    test.ctx.goals.create(test.agent, { objective: 'handle queue failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(goal?.blockedReason).toEqual({
      code: 'queue-failed',
      message: 'Could not queue goal round 1: queue rejected',
    })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('preserves a custom agent side effect when followup disarms before throwing', async () => {
    const test = await harness([])
    const realFollowup = test.agent.followup.bind(test.agent)
    vi.spyOn(test.agent, 'followup').mockImplementation((input) => {
      if (input.source.kind === 'goal') {
        test.ctx.goals.disarm(test.agent)
        throw new Error('queue rejected after disarm')
      }
      realFollowup(input)
    })
    test.ctx.goals.create(test.agent, { objective: 'preserve the newer activation state' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('contains a mutation failure inside the scheduler loop and fails closed', async () => {
    const test = await harness([textResponse('the only round')])
    // The only ctx.goals.block call in a completing one-round run is the
    // driver's round-limit stop, so the mock fails exactly that drive pass.
    vi.spyOn(test.ctx.goals, 'block').mockImplementationOnce(() => {
      throw new Error('round-limit block failed')
    })
    test.ctx.goals.create(test.agent, { objective: 'contain a driver failure', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('contains synchronous scheduler startup failure', async () => {
    const test = await harness([])
    vi.spyOn(test.ctx.agents, 'withoutInitiator').mockImplementationOnce(() => {
      throw 'scheduler closed'
    })
    test.ctx.goals.create(test.agent, { objective: 'fail startup closed' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal?.phase).toBe('active')
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('contains an asynchronously rejected scheduler task', async () => {
    const test = await harness([])
    vi.spyOn(test.ctx.agents, 'withoutInitiator').mockImplementationOnce(
      () => Promise.reject(new Error('scheduler task rejected')),
    )
    test.ctx.goals.create(test.agent, { objective: 'fail task closed' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal?.phase).toBe('active')
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('fails an initial pre-step read closed even when the first disarm attempt throws', async () => {
    const test = await harness([textResponse('retry after containment')])
    let armed = true
    onClaimedMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0 || !armed) return
      armed = false
      vi.spyOn(test.ctx.goals, 'get').mockImplementationOnce(() => {
        throw new Error('pre-step projection failed')
      })
      vi.spyOn(test.ctx.goals, 'disarm').mockImplementationOnce(() => {
        throw 'disarm failed'
      })
    })
    test.ctx.goals.create(test.agent, { objective: 'retry stale pre-step', maxGoalRounds: 1 })

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(test.adapter.requests).toHaveLength(1)
  })

  it('fails a post-hook read closed before the prompt can enter history', async () => {
    const test = await harness([])
    let armed = true
    test.ctx.on('agent/pre-step', ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && armed) {
        armed = false
        vi.spyOn(test.ctx.goals, 'get').mockImplementationOnce(() => {
          throw new Error('post-hook projection failed')
        })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'block post-hook failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('blocks forged goal attribution without touching an absent reservation', async () => {
    const test = await harness([])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'forged automatic work' }], source: { kind: 'goal', goalId: brandString<GoalId>('forged-goal'), revision: 1, round: 1 } }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(true)
  })

  it('leaves round-zero goal context to the ordinary pre-step chain', async () => {
    const test = await harness([textResponse('accepted context')])
    test.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'goal context' }],
      source: { kind: 'goal', goalId: brandString<GoalId>('context-goal'), revision: 1, round: 0 },
    }))

    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('goal context')
  })

  it('does not invent goal state when ordinary queued work is cancelled', async () => {
    const test = await harness([])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'cancel ordinary work' }], source: { kind: 'user' } }))
    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('disarms without durably pausing when cancellation belongs to unrelated human work', async () => {
    const test = await harness(['hang'])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect something first' }], source: { kind: 'user' } }))
    await waitForRequests(test.adapter, 1)
    const created = test.ctx.goals.create(test.agent, { objective: 'continue after inspection' })

    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      id: created.id,
      revision: created.revision,
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 0,
    })
  })

  it('falls back to disarming when a cancelled reservation cannot be paused', async () => {
    const test = await harness([])
    const cancel = onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0) return
      cancel()
      vi.spyOn(test.ctx.goals, 'pause').mockImplementationOnce(() => {
        throw new Error('pause failed')
      })
      test.agent.cancel({ kind: 'user' })
    })
    test.ctx.goals.create(test.agent, { objective: 'fail closed after cancellation' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', revision: 1, roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('rejects the step when downstream cancellation clears the reservation', async () => {
    const test = await harness([])
    let cancelled = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !cancelled) {
        cancelled = true
        agent.cancel({ kind: 'user' })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'cancel during pre-step' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    expect(goal?.roundsStarted).toBe(0)
    expect(test.adapter.requests).toHaveLength(0)
  })

  /** Keep terminal rows visible and deliver settlements independently of agent wakeups. */
  function provideJobs(ctx: Context) {
    const rows = new Map<JobId, JobView>()
    const listeners = new Set<JobEventListener>()
    const subscribed = Promise.withResolvers<JobEventFilter>()
    const list = vi.fn((owner?: SessionId) =>
      [...rows.values()].filter(job => job.owner === undefined || job.owner === owner))
    const registry: Pick<JobRegistry, 'list' | 'events'> = {
      list,
      events: {
        subscribe(filter, listener) {
          listeners.add(listener)
          subscribed.resolve(filter)
          return () => { listeners.delete(listener) }
        },
      },
    }
    const dispose = ctx.provide('jobs', registry as JobRegistry)

    function add(fields: Pick<JobView, 'owner' | 'status'>): JobView {
      const id = brandString<JobId>(`bash-${rows.size}`)
      const job = { id, kind: 'bash', label: id, startedAt: 0, output: { total: 0, earliest: 0 }, ...fields }
      rows.set(id, job)
      return job
    }

    function emit(event: JobEvent): void {
      for (const listener of listeners) listener(event)
    }

    function settle(job: JobView, status: 'completed' | 'failed' | 'killed' = 'completed', awaited = false): JobEvent {
      const terminal = { ...job, status, finishedAt: 1 }
      rows.set(job.id, terminal)
      const event: JobEvent = { type: 'settled', job: terminal, cause: status === 'killed' ? 'kill' : 'producer', awaited }
      emit(event)
      return event
    }

    return { add, settle, emit, list, listeners, subscribed: subscribed.promise, dispose }
  }

  it('skips job scans on ordinary idle and settlement notifications without a goal', async () => {
    const test = await harness([textResponse('plain answer')])
    const jobs = provideJobs(test.ctx)
    await jobs.subscribed
    const pending = jobs.add({ owner: test.agent.session.id, status: 'running' })

    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'check progress' }], source: { kind: 'user' } }))
    await test.agent.whenIdle()
    expect(test.adapter.requests).toHaveLength(1)
    expect(jobs.list).not.toHaveBeenCalled()

    jobs.settle(pending)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(jobs.list).not.toHaveBeenCalled()
  })

  it('waits for owned work to checkpoint a paused goal, then skips further job scans', async () => {
    const test = await harness([])
    const jobs = provideJobs(test.ctx)
    await jobs.subscribed
    const owner = test.agent.session.id
    const pending = jobs.add({ owner, status: 'stopping' })
    const flush = vi.spyOn(test.ctx.sessions, 'flush')
    const goal = test.ctx.goals.create(test.agent, { objective: 'pause before checkpoint' })
    test.ctx.goals.pause(test.agent, goal)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(jobs.list).toHaveBeenCalledWith(owner)
    expect(flush).not.toHaveBeenCalled()

    jobs.list.mockClear()
    const settled = jobs.settle(pending)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(flush).toHaveBeenCalledWith(test.agent.session)
    expect(jobs.list).toHaveBeenCalledTimes(1)
    jobs.list.mockClear()
    jobs.emit(settled)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(jobs.list).not.toHaveBeenCalled()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('waits for both owned jobs to settle out of order and reserves one round on repeated notifications', async () => {
    const test = await harness([textResponse('one round')])
    const jobs = provideJobs(test.ctx)
    expect(await jobs.subscribed).toEqual({ owners: 'scope' })
    const owner = test.agent.session.id
    const first = jobs.add({ owner, status: 'stopping' })
    const second = jobs.add({ owner, status: 'running' })
    jobs.add({ status: 'running' })
    const followup = vi.spyOn(test.agent, 'followup')
    const flush = vi.spyOn(test.ctx.sessions, 'flush')
    test.ctx.goals.create(test.agent, { objective: 'collect both results', maxGoalRounds: 1 })
    await vi.waitFor(() => { expect(jobs.list).toHaveBeenCalledWith(owner) })

    jobs.list.mockClear()
    const earlier = jobs.settle(second, 'failed')
    await vi.waitFor(() => { expect(jobs.list).toHaveBeenCalledWith(owner) })
    expect(flush).not.toHaveBeenCalled()
    expect(followup).not.toHaveBeenCalled()
    expect(test.ctx.goals.get(test.agent)?.roundsStarted).toBe(0)

    const last = jobs.settle(first, 'killed', true)
    jobs.emit(earlier)
    jobs.emit(last)
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(followup).toHaveBeenCalledTimes(1)
    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('Round: 1/1')
  })

  it('rechecks only the live owner on settlement and ignores unowned jobs and progress', async () => {
    const test = await harness([textResponse('other round')])
    const other = await createTestAgent(test.ctx, brandString<SessionId>('other'), { provider: 'mock', model: 'mock' })
    const jobs = provideJobs(test.ctx)
    await jobs.subscribed
    const owner = test.agent.session.id
    const pending = jobs.add({ owner, status: 'running' })
    const foreign = jobs.add({ owner: other.session.id, status: 'running' })
    test.ctx.goals.create(test.agent, { objective: 'still waiting', maxGoalRounds: 1 })
    test.ctx.goals.create(other, { objective: 'finish first', maxGoalRounds: 1 })
    await vi.waitFor(() => { expect(jobs.list).toHaveBeenCalledWith(other.session.id) })

    jobs.list.mockClear()
    jobs.emit({ type: 'progress', job: pending })
    jobs.settle(jobs.add({ status: 'running' }))
    jobs.settle(jobs.add({ owner: brandString<SessionId>('gone'), status: 'running' }))
    jobs.settle(foreign)
    await waitForGoal(test.ctx, other, goal => goal?.phase === 'blocked')

    expect(jobs.list).not.toHaveBeenCalledWith(owner)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('finish first')
  })

  it('continues an idle parent when its last job finishes after the idle notification', async () => {
    const test = await harness([textResponse('human answer'), textResponse('goal round')])
    const jobs = provideJobs(test.ctx)
    await jobs.subscribed
    const owner = test.agent.session.id
    const pending = jobs.add({ owner, status: 'running' })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'check progress' }], source: { kind: 'user' } }))
    test.ctx.goals.create(test.agent, { objective: 'use the result', maxGoalRounds: 1 })
    await test.agent.whenIdle()
    await vi.waitFor(() => { expect(jobs.list).toHaveBeenCalledWith(owner) })
    expect(test.agent.status).toBe('idle')
    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')

    jobs.settle(pending)
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[1]!)).toContain('Round: 1/1')
  })

  it('keeps a paused goal stopped and checks the resumed revision against current jobs on a stale settlement', async () => {
    const test = await harness([textResponse('after resume')])
    const jobs = provideJobs(test.ctx)
    await jobs.subscribed
    const owner = test.agent.session.id
    const pending = jobs.add({ owner, status: 'running' })
    const created = test.ctx.goals.create(test.agent, { objective: 'pause while waiting', maxGoalRounds: 1 })
    const paused = test.ctx.goals.pause(test.agent, created)
    const read = vi.spyOn(test.ctx.goals, 'get')
    const stale = jobs.settle(pending)
    await vi.waitFor(() => { expect(read).toHaveBeenCalledWith(test.agent) })
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'paused', activation: 'disarmed', roundsStarted: 0 })

    const current = jobs.add({ owner, status: 'running' })
    jobs.list.mockClear()
    const resumed = test.ctx.goals.resume(test.agent, paused)
    await vi.waitFor(() => { expect(jobs.list).toHaveBeenCalledWith(owner) })
    jobs.list.mockClear()
    jobs.emit(stale)
    await vi.waitFor(() => { expect(jobs.list).toHaveBeenCalledWith(owner) })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ revision: resumed.revision, roundsStarted: 0 })

    jobs.settle(current)
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(goalOperations(test.agent)).toEqual(['create', 'pause', 'resume', 'block'])
    expect(test.adapter.requests).toHaveLength(1)
  })

  it.each(['settlement', 'registry removal'])('recovers from %s before the job subscription attaches', async (change) => {
    const test = await harness([textResponse('ready during load')])
    const jobs = provideJobs(test.ctx)
    const owner = test.agent.session.id
    const pending = jobs.add({ owner, status: 'running' })
    test.ctx.goals.create(test.agent, { objective: 'watch a newly mounted registry', maxGoalRounds: 1 })
    expect(jobs.list).toHaveBeenCalledWith(owner)
    expect(jobs.listeners.size).toBe(0)
    if (change === 'settlement') jobs.settle(pending)
    else jobs.dispose()

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('releases a wait on registry unload and removes the replacement listener on driver unload', async () => {
    const test = await harness([textResponse('registry unloaded')])
    const jobs = provideJobs(test.ctx)
    await jobs.subscribed
    const owner = test.agent.session.id
    jobs.add({ owner, status: 'running' })
    test.ctx.goals.create(test.agent, { objective: 'continue without the registry', maxGoalRounds: 1 })
    await vi.waitFor(() => { expect(jobs.list).toHaveBeenCalledWith(owner) })
    jobs.dispose()

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(jobs.listeners.size).toBe(0)
    expect(test.adapter.requests).toHaveLength(1)
    const replacement = provideJobs(test.ctx)
    await replacement.subscribed
    expect(replacement.listeners.size).toBe(1)
    await test.driver.dispose()
    expect(replacement.listeners.size).toBe(0)
  })

  /** Provide a subagent service whose descendants settle only when the test says so. */
  function provideDescendants(ctx: Context): { settle(): void; waitForTreeWork: ReturnType<typeof vi.fn> } {
    let settle!: () => void
    const settled = new Promise<boolean>((resolve) => { settle = () => { resolve(true) } })
    const waitForTreeWork = vi.fn((_parent: Agent): Promise<boolean> => settled)
    const service: Pick<SubagentRuntime, 'waitForTreeWork'> = { waitForTreeWork }
    ctx.provide('subagents', service as SubagentRuntime)
    return { settle, waitForTreeWork }
  }

  it.each([
    ['checkpoint', 'running'],
    ['checkpoint', 'stopping'],
    ['descendants', 'running'],
    ['descendants', 'stopping'],
  ] as const)('rechecks jobs after waiting for %s while the goal is armed (job %s)', async (stage, status) => {
    const test = await harness([textResponse('all work settled')])
    const jobs = provideJobs(test.ctx)
    await jobs.subscribed
    const owner = test.agent.session.id
    const followup = vi.spyOn(test.agent, 'followup')
    const checkpoint = Promise.withResolvers<undefined>()
    const flush = vi.fn(() => checkpoint.promise)
    test.ctx.on('session/flush', flush)
    const descendants = provideDescendants(test.ctx)
    test.ctx.goals.create(test.agent, { objective: 'wait for all work', maxGoalRounds: 1 })
    await vi.waitFor(() => { expect(flush).toHaveBeenCalled() })
    if (stage === 'descendants') {
      checkpoint.resolve(undefined)
      await vi.waitFor(() => { expect(descendants.waitForTreeWork).toHaveBeenCalledWith(test.agent) })
    }

    jobs.list.mockClear()
    const pending = jobs.add({ owner, status })
    if (stage === 'checkpoint') checkpoint.resolve(undefined)
    descendants.settle()
    await vi.waitFor(() => { expect(jobs.list).toHaveBeenCalledWith(owner) })
    expect(followup).not.toHaveBeenCalled()
    if (stage === 'checkpoint') expect(descendants.waitForTreeWork).not.toHaveBeenCalled()

    jobs.settle(pending)
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(followup).toHaveBeenCalledTimes(1)
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('keeps an existing reservation when a job starts after the prompt is queued', async () => {
    const test = await harness([textResponse('reserved round'), textResponse('next round')])
    const jobs = provideJobs(test.ctx)
    await jobs.subscribed
    const started = Promise.withResolvers<JobView>()
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'goal' && message.source.round === 1) {
        started.resolve(jobs.add({ owner: test.agent.session.id, status: 'running' }))
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'honor the reservation', maxGoalRounds: 2 })
    const pending = await started.promise
    await test.agent.whenIdle()
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', roundsStarted: 1 })

    const settlement = jobs.settle(pending)
    jobs.emit(settlement)
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(2)
    expect(test.adapter.requests).toHaveLength(2)
  })

  it.each(['unload', 'unload without idle', 'user cancel'] as const)('releases a completed round with an open job (%s)', async (action) => {
    const test = await harness([textResponse('started job'), 'hang'])
    const jobs = provideJobs(test.ctx)
    await jobs.subscribed
    const started = Promise.withResolvers<JobView>()
    const human = createUserMessage({ content: [{ type: 'text', text: 'human work' }], source: { kind: 'user' } })
    onClaimedMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'goal' && message.source.round === 1) {
        started.resolve(jobs.add({ owner: test.agent.session.id, status: 'running' }))
        if (action === 'unload without idle') test.agent.followup(human)
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'wait for the job', maxGoalRounds: 1 })
    await started.promise
    if (action !== 'unload without idle') {
      await test.agent.whenIdle()
      test.agent.followup(human)
    }
    await waitForRequests(test.adapter, 2)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', activation: 'armed', roundsStarted: 1 })
    expect(requestText(test.adapter.requests[1]!)).toContain('human work')
    if (action !== 'user cancel') {
      const queued = createUserMessage({ content: [{ type: 'text', text: 'follow-up' }], source: { kind: 'user' } })
      test.agent.followup(queued)
      await test.driver.dispose()
      expect(test.adapter.requests[1]!.signal?.aborted).toBe(false)
      expect(test.agent.inbox.nextTurn).toEqual([queued])
    }
    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', activation: 'disarmed', roundsStarted: 1 })
    expect(goalOperations(test.agent)).not.toContain('pause')
  })

  it('reserves a round only after progressing descendants settle', async () => {
    const test = await harness([textResponse('round one')])
    const descendants = provideDescendants(test.ctx)
    test.ctx.goals.create(test.agent, { objective: 'wait for delegates', maxGoalRounds: 1 })

    await vi.waitFor(() => { expect(descendants.waitForTreeWork).toHaveBeenCalledWith(test.agent) })
    expect(test.adapter.requests).toHaveLength(0)

    descendants.settle()
    await waitForGoal(test.ctx, test.agent, goal => goal?.roundsStarted === 1)
    await waitForRequests(test.adapter, 1)
  })

  it('does not join descendants for an agent without an armed goal', async () => {
    const test = await harness([textResponse('plain answer')])
    const descendants = provideDescendants(test.ctx)

    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'no goal here' }], source: { kind: 'user' } }))
    await waitForRequests(test.adapter, 1)
    await test.agent.whenIdle()

    expect(descendants.waitForTreeWork).not.toHaveBeenCalled()
  })

  it('runs human work that arrives while descendants progress before the next round', async () => {
    const test = await harness([textResponse('human answer'), textResponse('goal answer')])
    const descendants = provideDescendants(test.ctx)
    test.ctx.goals.create(test.agent, { objective: 'yield to human input', maxGoalRounds: 1 })
    await vi.waitFor(() => { expect(descendants.waitForTreeWork).toHaveBeenCalled() })

    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human during the wait' }], source: { kind: 'user' } }))
    await waitForRequests(test.adapter, 1)
    descendants.settle()

    await waitForGoal(test.ctx, test.agent, goal => goal?.roundsStarted === 1)
    await waitForRequests(test.adapter, 2)
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
  })

  it.each([false, true])('rechecks activation after descendants settle (at round cap: %s)', async (atCap) => {
    const test = await harness([textResponse('one round')])
    const jobs = provideJobs(test.ctx)
    await jobs.subscribed
    const descendants = provideDescendants(test.ctx)
    if (atCap) descendants.waitForTreeWork.mockResolvedValueOnce(false)
    const followup = vi.spyOn(test.agent, 'followup')
    const block = vi.spyOn(test.ctx.goals, 'block')
    test.ctx.goals.create(test.agent, { objective: 'stop automatic work', maxGoalRounds: 1 })
    await vi.waitFor(() => { expect(descendants.waitForTreeWork).toHaveBeenCalledTimes(atCap ? 2 : 1) })
    followup.mockClear()
    jobs.list.mockClear()
    test.ctx.goals.disarm(test.agent)
    descendants.settle()
    await new Promise<void>(resolve => setImmediate(resolve))

    expect(jobs.list).not.toHaveBeenCalled()
    expect(followup).not.toHaveBeenCalled()
    expect(block).not.toHaveBeenCalled()
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', activation: 'disarmed' })
  })

  it('reserves no round for a goal paused while descendants progress', async () => {
    const test = await harness([])
    const descendants = provideDescendants(test.ctx)
    const created = test.ctx.goals.create(test.agent, { objective: 'pause during the wait' })
    await vi.waitFor(() => { expect(descendants.waitForTreeWork).toHaveBeenCalled() })

    test.ctx.goals.pause(test.agent, { id: created.id, revision: created.revision })
    descendants.settle()

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'paused')
    await test.agent.whenIdle()
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('lets the driver unload while descendants progress', async () => {
    const test = await harness([])
    const descendants = provideDescendants(test.ctx)
    test.ctx.goals.create(test.agent, { objective: 'unload while delegates run' })
    await vi.waitFor(() => { expect(descendants.waitForTreeWork).toHaveBeenCalled() })

    await test.driver.dispose()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('disarms and cancels an admitted round before driver teardown completes', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'survive plugin unload' })
    await waitForRequests(test.adapter, 1)

    await test.driver.dispose()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 1,
    })
    expect(test.agent.status).toBe('idle')
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('keeps a running goal active when its Agent is disposed mid-round', async () => {
    const test = await harness(['hang'])
    const handle = await test.ctx.agents.create({
      sessionId: brandString<SessionId>('goal-session-agent-disposed'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    test.ctx.goals.create(handle.agent, { objective: 'survive agent disposal' })
    await waitForRequests(test.adapter, 1)

    await handle.dispose()

    // Disposal aborts the round with the `disposed` cause, which is no pause decision.
    expect(goalOperations(handle.agent)).toEqual(['create'])
  })

  it('keeps a running goal active and starts no round when only its Agent owner unloads', async () => {
    const test = await harness(['hang'])
    let agent: Agent | undefined
    // Reloading or disabling the owner plugin at runtime disposes the Agents it created.
    const owner = await test.ctx.plugin({
      name: 'goal-test-reloaded-owner',
      inject: ['agents'],
      async apply(ownerCtx: Context) {
        agent = (await ownerCtx.agents.create({
          sessionId: brandString<SessionId>('goal-session-owner-unload'),
          agentOptions: { provider: 'mock', model: 'mock' },
        })).agent
      },
    })
    if (agent === undefined) throw new Error('the owner did not create its Agent')
    test.ctx.goals.create(agent, { objective: 'survive owner reload' })
    await waitForRequests(test.adapter, 1)

    await owner.dispose()

    expect(goalOperations(agent)).toEqual(['create'])
    expect(test.adapter.requests).toHaveLength(1)
  })

  it.each([true, false])('keeps a running goal active when root disposal unloads its Agent owner first: %s', async (ownerUnloadsFirst) => {
    const test = await harness(['hang'])
    // An owner depending on a root-provided service unloads before its root's other
    // children, as the Web Session controller does under the Cordis teardown order.
    test.ctx.provide('goalTestRootService', {})
    let agent: Agent | undefined
    await test.ctx.plugin({
      name: 'goal-test-agent-owner',
      inject: ownerUnloadsFirst ? ['goalTestRootService', 'agents'] : ['agents'],
      async apply(owner: Context) {
        agent = (await owner.agents.create({
          sessionId: brandString<SessionId>(`goal-session-root-disposal-${String(ownerUnloadsFirst)}`),
          agentOptions: { provider: 'mock', model: 'mock' },
        })).agent
      },
    })
    if (agent === undefined) throw new Error('the owner did not create its Agent')
    test.ctx.goals.create(agent, { objective: 'survive shutdown' })
    await waitForRequests(test.adapter, 1)

    await test.ctx.fiber.dispose()

    expect(goalOperations(agent)).toEqual(['create'])
  })

  it('cancels an accepted queued round and awaits its driver task during teardown', async () => {
    const test = await harness([])
    let unloading: Promise<void> | undefined
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'goal' && unloading === undefined) {
        unloading = Promise.resolve(test.driver.dispose())
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'unload while queued' })
    await vi.waitFor(() => { expect(unloading).toBeDefined() })
    await unloading

    expect(test.agent.inbox.nextTurn).toEqual([])
    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 0,
    })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('resets process-local scheduling state at a session-start edge', async () => {
    const test = await harness([textResponse('after explicit resume')])
    const created = test.ctx.goals.create(test.agent, { objective: 'restart safely', maxGoalRounds: 1 })
    await agentEvents(test.ctx, test.agent).serial('agent/created', { source: 'resume' })
    await Promise.resolve()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ activation: 'disarmed', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)

    test.ctx.goals.resume(test.agent, created)
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('disarms when a round turn/end cannot commit', async () => {
    const test = await harness([textResponse('round ran')])
    test.ctx.on('internal/dispatch', (_mode, name, args) => {
      if (name !== 'session/event') return
      const event = args[1] as { type: string }
      if (event.type === 'turn/end') throw new Error('turn close permanently rejected')
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a lost turn end' })
    await waitForRequests(test.adapter, 1)
    await test.agent.whenIdle()
    await new Promise((resolve) => { setImmediate(resolve) })

    expect(test.adapter.requests).toHaveLength(1)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
    })
  })

  it('disarms instead of continuing when a plugin reports a post-turn persistence failure', async () => {
    const test = await harness([textResponse('round one')])
    test.ctx.on('session/event', (session, event) => {
      if (session === test.agent.session && event.type === 'turn/end') {
        agentEvents(test.ctx, test.agent).emit('agent/error', { turn: event.data.turn, step: 1, error: new Error('post-turn flush failed') })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'stop when durability is lost', maxGoalRounds: 8 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('ignores a post-turn failure reported for a retired agent', async () => {
    const test = await harness([textResponse('ordinary work')])
    const handle = await test.ctx.agents.create({
      sessionId: brandString<SessionId>('goal-session-retired'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'one ordinary turn' }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
    const closed = handle.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    if (closed?.type !== 'turn/end') throw new Error('expected a closed turn')
    await handle.dispose()
    const warn = vi.spyOn(test.ctx.logger, 'warn')

    agentEvents(test.ctx, handle.agent).emit('agent/error', { turn: closed.data.turn, step: 1, error: new Error('late flush failure') })

    expect(test.ctx.agents.get(handle.agent.id)).toBeUndefined()
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('goal-round-driver'))
  })

  it('keeps terminal agent failure disarmed and defers queued human work until another wakeup', async () => {
    const test = await harness([new Error('round one broke'), textResponse('human answer')])
    let queued = false
    test.ctx.on('session/event', (session, event) => {
      if (session !== test.agent.session || queued) return
      if (event.type === 'user/message' && event.data.source.kind === 'goal') {
        queued = true
        queueMicrotask(() => {
          test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human interleaved' }], source: { kind: 'user' } }))
        })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a stale failure', maxGoalRounds: 1 })

    await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'active' && current.activation === 'disarmed')

    expect(test.adapter.requests).toHaveLength(1)
    expect(test.agent.inbox.nextTurn).toHaveLength(1)

    test.agent.steer(createUserMessage({ content: [{ type: 'text', text: 'resume after failure' }], source: { kind: 'user' } }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[1]!)).toContain('human interleaved')
    expect(requestText(test.adapter.requests[1]!)).toContain('resume after failure')
  })

  it('waits for work queued by a pause observer before considering the next round', async () => {
    const test = await harness(['hang', textResponse('inspection answer')])
    test.ctx.on('goal/changed', ({ agent, change }) => {
      if (agent === test.agent && change.operation === 'pause') {
        agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect the pause' }], source: { kind: 'user' } }))
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'pause then inspect' })
    await waitForRequests(test.adapter, 1)

    test.agent.cancel({ kind: 'user' })
    await waitForRequests(test.adapter, 2)
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'paused',
      roundsStarted: 1,
      activation: 'disarmed',
    })
    expect(requestText(test.adapter.requests[1]!)).toContain('inspect the pause')
  })

  it('does not re-block a goal the downstream veto already saw cancelled', async () => {
    const test = await harness([])
    let vetoed = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !vetoed) {
        vetoed = true
        agent.cancel({ kind: 'user' })
        return Promise.resolve<PreStepDecision>({
          kind: 'reject',
        })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'veto after cancellation' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    // Cancellation already cleared the reservation and paused the goal, so the
    // veto neither touches an absent attempt nor blocks the paused goal.
    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('withdraws only its own returned claim when unloading during pre-step', async () => {
    const test = await harness([])
    let release: (() => void) | undefined
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && release === undefined) {
        await new Promise<void>((resolve) => { release = resolve })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'unload during pre-step' })
    await vi.waitFor(() => { expect(release).toBeDefined() })
    const human = createUserMessage({ content: [{ type: 'text', text: 'follow-up' }], source: { kind: 'user' } })
    test.agent.followup(human)

    const disposal = Promise.resolve(test.driver.dispose())
    await waitForGoal(test.ctx, test.agent, goal => goal?.activation === 'disarmed')
    release?.()
    await disposal

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.agent.inbox.nextTurn).toEqual([human])
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(true)
  })

  it('ignores session events without an exact owning agent and retires disposed agent state', async () => {
    const test = await harness([])
    const orphan = await createLiveSession(test.ctx, { id: brandString<SessionId>('goal-session-orphan') })
    orphan.append('turn/start', {
      turn: 1,
    })
    orphan.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const handle = await test.ctx.agents.create({
      sessionId: brandString<SessionId>('goal-session-disposed'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await handle.dispose()

    expect(test.ctx.agents.get(handle.agent.id)).toBeUndefined()
  })
})
