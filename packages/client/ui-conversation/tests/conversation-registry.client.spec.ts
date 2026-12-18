import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createAssistantMessage, LlmAttemptId } from '@deepseek-ai/dsh-llm'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  createScope, MutableSessionEventSource,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ISessions, SessionBinding, SessionEventLike, SessionFace, SessionListState, SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import {
  ConversationEventRegistry, ConversationNodeAssembler, ConversationViewRegistry, UiConversation,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  ConversationNodeDefinition, ConversationViewDefinition, ConversationViewNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ConversationUpdateError } from '../src/client/conversation/assembler.ts'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationViewSnapshotMap {
    /** Node ids published by the incremental-failure recovery test view. */
    'recovery-probe': readonly string[]
  }
}

const SESSION_ID = 'resident' as SessionId

afterEach(() => { vi.unstubAllGlobals() })

function sessionSnapshot(): SessionSnapshot {
  return {
    sessionId: SESSION_ID,
    pendingSubmissions: [],
    running: false,
    subagent: null,
    removed: false,
    openState: 'open',
    openError: null,
    hasMore: false,
    loadingOlder: false, historyLoadStatus: 'idle', historyWasPartial: false,
    promptError: null,
    blank: true,
    lastAgentError: null,
    promptAttempted: false,
    awaitingFirstTurn: false,
  }
}

function fakeSession(): SessionFace {
  const snapshot = createSnapshotStore(sessionSnapshot())
  return {
    sessionId: SESSION_ID,
    projections: { faceOf: () => createSnapshotStore<unknown>(undefined) },
    getSnapshot: () => snapshot.getSnapshot(),
    subscribe: listener => snapshot.subscribe(listener),
    beginSubmission: () => ({ requestId: 'test-req' as never, abandon: () => {} }),
    prompt: () => Promise.reject(new Error('unused fake Session operation')),
    readAttachment: () => Promise.reject(new Error('unused fake Session operation')),
    updateQueue: () => Promise.reject(new Error('unused fake Session operation')),
    cancel: () => Promise.reject(new Error('unused fake Session operation')),
    rename: () => Promise.reject(new Error('unused fake Session operation')),
    loadOlder: () => Promise.reject(new Error('unused fake Session operation')),
    consumeOlder: () => { throw new Error('unused fake Session operation') },
    loadThrough: () => Promise.reject(new Error('unused fake Session operation')),
    command: () => Promise.reject(new Error('unused fake Session operation')),
  }
}

function fakeSessions(ctx: Context): { sessions: ISessions; binding: SessionBinding } {
  const scope = createScope(ctx, SESSION_ID)
  const binding: SessionBinding = {
    sessionId: SESSION_ID,
    session: fakeSession(),
    eventSource: new MutableSessionEventSource(),
    ctx: scope.ctx,
  }
  const list = createSnapshotStore<SessionListState>({
    ids: [],
    byId: {},
    phase: 'ready',
    projectionsBySession: {},
  })
  const reference = {
    sessionId: SESSION_ID,
    binding,
    ready: Promise.resolve(binding),
    release: () => {},
    [Symbol.dispose]() {},
  }
  const sessions: ISessions = {
    list,
    searchResultLimit: 50,
    create: () => Promise.reject(new Error('unused fake Sessions operation')),
    retain: () => reference,
    using: async (_target, _options, operation) => await operation(reference),
    retainInfo: () => createSnapshotStore({ referenceCount: 1, retainedBy: {} }),
    subagentAddress: () => undefined,
    refreshProjections: () => Promise.reject(new Error('unused fake Sessions operation')),
    refresh: () => Promise.reject(new Error('unused fake Sessions operation')),
    search: () => Promise.reject(new Error('unused fake Sessions operation')),
    fork: () => Promise.reject(new Error('unused fake Sessions operation')),
    delete: () => Promise.reject(new Error('unused fake Sessions operation')),
    scope: id => id === SESSION_ID ? binding.ctx : undefined,
    scopeOf: candidate => candidate === binding.ctx ? SESSION_ID : undefined,
    sessionOf: candidate => candidate === binding.ctx ? binding.session : undefined,
    binding: id => id === SESSION_ID ? binding : undefined,
  }
  return { sessions, binding }
}

function eventDefinition(kind: string): ConversationNodeDefinition<null> {
  return {
    kind,
    target: 'chat',
    match: () => null,
    start: () => null,
    update: context => context.state,
    buildViewNode: () => null,
  }
}

function viewDefinition(target: string): ConversationViewDefinition<ConversationViewNode, null> {
  return {
    target,
    create: () => ({
      empty: null,
      replace: () => null,
      apply: () => null,
    }),
  }
}

async function bootRegistries(): Promise<{
  ctx: Context
  uiConversation: UiConversation
  binding: SessionBinding
  events: ConversationEventRegistry
  views: ConversationViewRegistry
}> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const { sessions, binding } = fakeSessions(ctx)
  const uiConversation = new UiConversation(ctx, sessions)
  return {
    ctx,
    uiConversation,
    binding,
    events: uiConversation.events,
    views: uiConversation.views,
  }
}

describe('Conversation registries', () => {
  it('publishes open turns without an active view and detaches when the Session scope ends', async () => {
    const { uiConversation, binding } = await bootRegistries()
    const conversation = uiConversation.binding(binding)
    const source = binding.eventSource as MutableSessionEventSource
    const openTurn = conversation.openTurn
    const published: (number | undefined)[] = []
    const listener = vi.fn(() => { published.push(openTurn.getSnapshot()) })
    const unsubscribe = openTurn.subscribe(listener)
    expect(openTurn.getSnapshot()).toBeUndefined()
    expect(conversation.snapshot.getSnapshot().activeTargets.size).toBe(0)
    source.append({ type: 'event', event: {
      type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 },
    } })
    expect(openTurn.getSnapshot()).toBe(1)
    source.append({ type: 'event', event: {
      type: 'step/start', seq: SessionSeq(2), time: 2, data: { turn: 1, step: 1 },
    } })
    expect(listener).toHaveBeenCalledOnce()
    source.append({ type: 'event', event: {
      type: 'turn/end', seq: SessionSeq(3), time: 3, data: { turn: 1, reason: { kind: 'completed' } },
    } })
    expect(openTurn.getSnapshot()).toBeUndefined()
    source.append({ type: 'event', event: {
      type: 'turn/start', seq: SessionSeq(4), time: 4, data: { turn: 2 },
    } })
    expect(openTurn.getSnapshot()).toBe(2)
    expect(published).toEqual([1, undefined, 2])
    expect(uiConversation.binding(binding).openTurn).toBe(openTurn)
    expect(conversation.snapshot.getSnapshot().activeTargets.size).toBe(0)
    unsubscribe()
    listener.mockClear()
    source.append({ type: 'event', event: {
      type: 'turn/end', seq: SessionSeq(5), time: 5, data: { turn: 2, reason: { kind: 'completed' } },
    } })
    expect(openTurn.getSnapshot()).toBeUndefined()
    expect(listener).not.toHaveBeenCalled()
    const unsubscribeAgain = openTurn.subscribe(listener)
    await binding.ctx.fiber.dispose()
    listener.mockClear()
    source.append({ type: 'event', event: {
      type: 'turn/start', seq: SessionSeq(6), time: 6, data: { turn: 3 },
    } })
    expect(listener).not.toHaveBeenCalled()
    expect(openTurn.getSnapshot()).toBeUndefined()
    unsubscribeAgain()
  })

  it('requires a loaded turn start and follows prepended history and replacement windows', async () => {
    const { uiConversation, binding } = await bootRegistries()
    const source = binding.eventSource as MutableSessionEventSource
    source.replace([{ type: 'event', event: {
      type: 'step/start', seq: SessionSeq(2), time: 2, data: { turn: 7, step: 1 },
    } }], true)
    const openTurn = uiConversation.binding(binding).openTurn
    expect(openTurn.getSnapshot()).toBeUndefined()
    source.prepend([{ type: 'event', event: {
      type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 7 },
    } }], false)
    expect(openTurn.getSnapshot()).toBe(7)
    source.replace([{ type: 'event', event: {
      type: 'turn/end', seq: SessionSeq(3), time: 3, data: { turn: 7, reason: { kind: 'completed' } },
    } }], true)
    expect(openTurn.getSnapshot()).toBeUndefined()
    source.replace([{ type: 'event', event: {
      type: 'turn/start', seq: SessionSeq(4), time: 4, data: { turn: 8 },
    } }], false)
    expect(openTurn.getSnapshot()).toBe(8)
  })

  it('publishes the rebuilt window after an incremental update throws and keeps applying later events', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => { errors.mockRestore() })
    const { uiConversation, binding, events, views } = await bootRegistries()
    const toggle: ConversationNodeDefinition<boolean> = {
      kind: 'toggle',
      target: 'recovery-probe',
      match: event => event.type === 'turn/start'
        ? { id: String(event.data.turn), role: 'start' }
        : event.type === 'turn/end' ? { id: String(event.data.turn), role: 'update' } : null,
      start: () => true,
      update: () => false,
      // Withdrawing a shown Node violates the incremental contract.
      buildViewNode: context => context.state === true
        ? { key: context.key, kind: 'toggle', id: context.id, target: 'recovery-probe', data: null }
        : null,
    }
    events.register(toggle)
    views.register({
      target: 'recovery-probe',
      create: () => {
        let keys: readonly string[] = []
        return {
          empty: keys,
          replace: ({ nodes }) => (keys = nodes.map(node => node.id)),
          apply: ({ upserts }) => (keys = [...new Set([...keys, ...upserts.map(node => node.id)])]),
        }
      },
    } satisfies ConversationViewDefinition<ConversationViewNode, readonly string[]>)
    await Promise.resolve()
    const conversation = uiConversation.binding(binding)
    conversation.activate('recovery-probe')
    const probe = conversation.target('recovery-probe')
    const published: (readonly string[] | undefined)[] = []
    const unsubscribe = conversation.snapshot.subscribe(() => { published.push(probe.getSnapshot()) })
    onTestFinished(unsubscribe)
    const source = binding.eventSource as MutableSessionEventSource

    source.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } } })
    source.append({ type: 'event', event: {
      type: 'turn/end', seq: SessionSeq(2), time: 2, data: { turn: 1, reason: { kind: 'completed' } },
    } })
    expect(errors).toHaveBeenCalledOnce()
    const failure: unknown = errors.mock.calls[0]?.[1]
    expect(failure).toBeInstanceOf(ConversationUpdateError)
    expect((failure as ConversationUpdateError).rebuilt).toBe(true)
    expect(String((failure as ConversationUpdateError).cause)).toMatch(/withdrew materialized target "recovery-probe"/)

    source.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 3, data: { turn: 2 } } })
    expect(errors).toHaveBeenCalledOnce()
    expect(published).toEqual([['1'], [], ['2']])
  })

  it('reports both failures and publishes nothing when replacing the views after a failed update also fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => { errors.mockRestore() })
    const { uiConversation, binding, events, views } = await bootRegistries()
    const broken: ConversationNodeDefinition<boolean> = {
      kind: 'broken',
      target: 'chat',
      match: event => event.type === 'turn/start'
        ? { id: String(event.data.turn), role: 'start' }
        : event.type === 'turn/end' ? { id: String(event.data.turn), role: 'update' } : null,
      start: () => true,
      update: () => false,
      buildViewNode: (context) => {
        if (context.state !== true) throw new Error('closed turn cannot render')
        return { key: context.key, kind: 'broken', id: context.id, target: 'chat', data: null }
      },
    }
    events.register(broken)
    views.register(viewDefinition('chat'))
    await Promise.resolve()
    const conversation = uiConversation.binding(binding)
    conversation.activate('chat')
    const listener = vi.fn()
    const unsubscribe = conversation.snapshot.subscribe(listener)
    onTestFinished(unsubscribe)
    const source = binding.eventSource as MutableSessionEventSource

    source.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } } })
    expect(listener).toHaveBeenCalledOnce()
    source.append({ type: 'event', event: {
      type: 'turn/end', seq: SessionSeq(2), time: 2, data: { turn: 1, reason: { kind: 'completed' } },
    } })
    expect(errors).toHaveBeenCalledOnce()
    const failure: unknown = errors.mock.calls[0]?.[1]
    expect(failure).toBeInstanceOf(ConversationUpdateError)
    expect((failure as ConversationUpdateError).rebuilt).toBe(false)
    const cause = (failure as ConversationUpdateError).cause
    expect(cause).toBeInstanceOf(AggregateError)
    expect((cause as AggregateError).errors.map(error => (error as Error).message))
      .toEqual(['closed turn cannot render', 'closed turn cannot render'])
    expect(listener).toHaveBeenCalledOnce()
  })

  it('publishes stream-paced updates on one trailing timer and lets immediate updates preempt it', async () => {
    // The pacing needs a frame clock to exist (a screen), but must not ask it for frames.
    const requestFrame = vi.fn(() => 1)
    vi.stubGlobal('requestAnimationFrame', requestFrame)
    const { uiConversation, binding, events, views } = await bootRegistries()
    const definition: ConversationNodeDefinition<number> = {
      kind: 'frame-probe',
      target: 'chat',
      match: event => event.type === 'turn/start'
        ? { id: String(event.data.turn), role: 'start' }
        : event.type === 'assistant/live-chunk' || event.type === 'assistant/message'
          ? { id: String(event.data.turn), role: 'update' }
          : null,
      start: () => 0,
      update: context => context.state + 1,
      publication: match => match.event.type === 'assistant/live-chunk' ? 'animation-frame' : 'immediate',
      buildViewNode: context => ({
        key: context.key,
        kind: 'frame-probe',
        id: context.id,
        target: 'chat',
        data: context.state,
      }),
    }
    events.register(definition)
    views.register(viewDefinition('chat'))
    await Promise.resolve()
    const conversation = uiConversation.binding(binding)
    conversation.activate('chat')
    const listener = vi.fn()
    const unsubscribe = conversation.snapshot.subscribe(listener)
    const source = binding.eventSource as MutableSessionEventSource
    const append = (event: SessionEventLike): void => {
      source.append(event.type === 'assistant/live-chunk'
        ? { type: 'transient', event }
        : { type: 'event', event })
    }

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })

    append({ seq: SessionSeq(1), time: 1, type: 'turn/start', data: { turn: 1 } })
    listener.mockClear()
    append({
      seq: SessionSeq(2),
      time: 2,
      type: 'assistant/live-chunk',
      data: {
        attemptId: LlmAttemptId('frame-probe'),
        turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'a' },
      },
    })
    // The window opens at the first waiting chunk: a later chunk must not push the flush back.
    vi.advanceTimersByTime(40)
    append({
      seq: SessionSeq(3),
      time: 3,
      type: 'assistant/live-chunk',
      data: {
        attemptId: LlmAttemptId('frame-probe'),
        turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'b' },
      },
    })
    expect(vi.getTimerCount()).toBe(1)
    expect(listener).not.toHaveBeenCalled()

    vi.advanceTimersByTime(25)
    expect(listener).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(listener).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)

    append({
      seq: SessionSeq(4),
      time: 4,
      type: 'assistant/live-chunk',
      data: {
        attemptId: LlmAttemptId('frame-probe'),
        turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'c' },
      },
    })
    expect(vi.getTimerCount()).toBe(1)
    source.settleAssistant(LlmAttemptId('frame-probe'), {
      type: 'event',
      event: {
        seq: SessionSeq(5),
        time: 5,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            content: [],
            source: { provider: 'test', model: 'test' },
          }),
          stream: [],
        },
        surfaceOp: 'append',
      },
    })
    expect(vi.getTimerCount()).toBe(0)
    expect(listener).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(1000)
    expect(listener).toHaveBeenCalledTimes(2)

    // A flush still pending when the binding goes away must not publish later.
    append({
      seq: SessionSeq(6),
      time: 6,
      type: 'assistant/live-chunk',
      data: {
        attemptId: LlmAttemptId('frame-probe-2'),
        turn: 1, step: 2, chunk: { type: 'text-delta', index: 0, text: 'd' },
      },
    })
    expect(vi.getTimerCount()).toBe(1)
    await binding.ctx.fiber.dispose()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(1000)
    expect(listener).toHaveBeenCalledTimes(2)
    expect(requestFrame).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('rejects duplicate Event Definitions and disposes an ordinary registration once', async () => {
    const { events } = await bootRegistries()
    const definition = eventDefinition('message')
    const dispose = events.register(definition)

    expect(events.entries()).toEqual([definition])
    expect(() => events.register(eventDefinition('message'))).toThrow(/already registered/)

    dispose()
    dispose()
    expect(events.entries()).toEqual([])
  })

  it('rejects a duplicate fallback and clears it through its idempotent disposer', async () => {
    const { events } = await bootRegistries()
    const fallback = eventDefinition('unknown')
    const dispose = events.registerFallback(fallback)

    expect(events.fallbackEntry()).toBe(fallback)
    expect(() => events.registerFallback(eventDefinition('other'))).toThrow(/already registered/)

    dispose()
    dispose()
    expect(events.fallbackEntry()).toBeUndefined()
  })

  it('rejects rendering Definitions that omit either target or builder', async () => {
    const { events } = await bootRegistries()
    const targetOnly: ConversationNodeDefinition<null> = {
      kind: 'target-only',
      target: 'chat',
      match: () => null,
      start: () => null,
      update: context => context.state,
    }
    const builderOnly: ConversationNodeDefinition<null> = {
      kind: 'builder-only',
      match: () => null,
      start: () => null,
      update: context => context.state,
      buildViewNode: () => null,
    }

    expect(() => events.register(targetOnly)).toThrow(/target and buildViewNode together/)
    expect(() => events.register(builderOnly)).toThrow(/target and buildViewNode together/)
  })

  it('rejects a State-only Definition as the unmatched-event fallback', async () => {
    const { events } = await bootRegistries()
    const fallback: ConversationNodeDefinition<null> = {
      kind: 'state-only-fallback',
      match: () => null,
      start: () => null,
      update: context => context.state,
    }

    expect(() => events.registerFallback(fallback))
      .toThrow('conversation fallback Definition must declare a target')
  })

  it('rejects duplicate view targets and disposes a view registration once', async () => {
    const { views } = await bootRegistries()
    const definition = viewDefinition('chat')
    const dispose = views.register(definition)

    expect(views.entries()).toEqual([definition])
    expect(() => views.register(viewDefinition('chat'))).toThrow(/already registered/)

    dispose()
    dispose()
    expect(views.entries()).toEqual([])
  })

  it('removes Event, fallback, and view contributions with their caller fiber', async () => {
    const { ctx, events, views } = await bootRegistries()
    const feature = ctx.inject(['uiConversation'], (featureCtx) => {
      featureCtx.uiConversation.events.register(eventDefinition('message'))
      featureCtx.uiConversation.events.registerFallback(eventDefinition('unknown'))
      featureCtx.uiConversation.views.register(viewDefinition('chat'))
    })
    await feature.await()

    expect(events.entries()).toHaveLength(1)
    expect(events.fallbackEntry()).toBeDefined()
    expect(events.forEvent('turn/start').size).toBe(1)
    expect(views.entries()).toHaveLength(1)

    await feature.dispose()
    expect(events.entries()).toEqual([])
    expect(events.fallbackEntry()).toBeUndefined()
    expect(events.forEvent('turn/start').size).toBe(0)
    expect(views.entries()).toEqual([])
  })

  it('coalesces one turn of registry changes into one rebuild per resident Conversation', async () => {
    const { uiConversation, binding, events, views } = await bootRegistries()
    uiConversation.binding(binding)
    const rebuild = vi.spyOn(ConversationNodeAssembler.prototype, 'rebuildRegistry')

    events.register(eventDefinition('message'))
    views.register(viewDefinition('chat'))
    events.register(eventDefinition('tool'))
    expect(rebuild).not.toHaveBeenCalled()

    await Promise.resolve()
    expect(rebuild).toHaveBeenCalledOnce()

    views.register(viewDefinition('trajectory'))
    await Promise.resolve()
    expect(rebuild).toHaveBeenCalledTimes(2)
    rebuild.mockRestore()
  })

  it('activates each target on explicit selection or first use and deactivates it when its last subscriber leaves', async () => {
    const { uiConversation, binding, views } = await bootRegistries()
    const chat = viewDefinition('chat')
    const trajectory = viewDefinition('trajectory')
    const createChat = vi.spyOn(chat, 'create')
    const createTrajectory = vi.spyOn(trajectory, 'create')
    views.register(chat)
    const disposeTrajectory = views.register(trajectory)
    await Promise.resolve()

    const conversation = uiConversation.binding(binding)
    const chatSource = conversation.target('chat')
    const trajectorySource = conversation.target('trajectory')
    expect(createChat).not.toHaveBeenCalled()
    expect(createTrajectory).not.toHaveBeenCalled()

    conversation.activate('chat')
    expect(createChat).toHaveBeenCalledOnce()

    const unsubscribeChat = chatSource.subscribe(vi.fn())
    const trajectoryListener = vi.fn()
    const unsubscribeTrajectory = trajectorySource.subscribe(trajectoryListener)
    unsubscribeChat()
    const unsubscribeTrajectoryAgain = trajectorySource.subscribe(vi.fn())
    unsubscribeTrajectoryAgain()
    expect(createChat).toHaveBeenCalledOnce()
    expect(createTrajectory).toHaveBeenCalledOnce()
    // chat's last unsubscribe deactivated it and published once; the trajectory pair stayed active and quiet.
    expect(trajectoryListener).toHaveBeenCalledTimes(2)

    disposeTrajectory()
    await Promise.resolve()
    expect(trajectorySource.getSnapshot()).toBeUndefined()
    expect(trajectoryListener).toHaveBeenCalledTimes(2)
    unsubscribeTrajectory()
  })

  it('deactivates a hidden target, skips its streaming rebuilds, and catches it up on reactivation', async () => {
    const { uiConversation, binding, events, views } = await bootRegistries()
    const replace = vi.fn(() => null)
    const apply = vi.fn(() => null)
    const trajectory: ConversationViewDefinition<ConversationViewNode, null> = {
      target: 'trajectory',
      create: () => ({ empty: null, replace, apply }),
    }
    views.register(trajectory)
    events.register({
      kind: 'hidden-probe',
      target: 'trajectory',
      match: event => event.type === 'turn/start'
        ? { id: String(event.data.turn), role: 'start' }
        : null,
      start: () => null,
      update: context => context.state,
      buildViewNode: context => ({
        key: context.key,
        kind: 'hidden-probe',
        id: context.id,
        target: 'trajectory',
        data: context.state,
      }),
    })
    await Promise.resolve()

    const conversation = uiConversation.binding(binding)
    const source = binding.eventSource as MutableSessionEventSource
    conversation.activate('trajectory')
    expect(replace).toHaveBeenCalledOnce()

    source.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } } })
    source.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(2), time: 2, data: { turn: 2 } } })
    expect(apply).toHaveBeenCalledTimes(2)

    conversation.deactivate('trajectory')
    source.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(3), time: 3, data: { turn: 3 } } })
    source.append({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(4), time: 4, data: { turn: 4 } } })
    expect(apply).toHaveBeenCalledTimes(2)
    expect(replace).toHaveBeenCalledOnce()

    conversation.activate('trajectory')
    expect(replace).toHaveBeenCalledTimes(2)
    expect(apply).toHaveBeenCalledTimes(2)
  })
})
