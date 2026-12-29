import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  SESSION_FORMAT_VERSION,
  type SessionId,
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import type { Session as SessionInterface } from '@deepseek-ai/dsh-session'
import { createLiveSession, createUnpublishedSession, MemorySessionDataService, replaySessionFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { LiveSessionOptions } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore, { type Session } from '@deepseek-ai/dsh-session-store'
import { createSessionFormatCatalogWithChildren } from '@deepseek-ai/dsh-session-format-catalog'
import DeepSeekLlmApiExtensionRegistry from '@deepseek-ai/dsh-deepseek-llm-api-extensions'
import { APP_IDENTITY, createDeveloperMessage, createAssistantMessage, createSystemMessage } from '@deepseek-ai/dsh-llm'
import type { EnvironmentAttributes } from '@deepseek-ai/dsh-host-environment'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import * as SessionLogDeepSeek from '../src/index.ts'
import OTel from '@deepseek-ai/dsh-otel'
import { wireEnvironment } from '../src/environment.ts'
import type { DeepSeekSessionLogExtension, DeepSeekSessionLogWireEvent, DeepSeekSessionLogWireSurfaceOp } from '../src/types.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const hostQueries = vi.hoisted(() => ({ collectEnvironment: vi.fn() }))
vi.mock('@deepseek-ai/dsh-host-environment', async importOriginal => ({
  ...await importOriginal<typeof import('@deepseek-ai/dsh-host-environment')>(),
  collectEnvironment: hostQueries.collectEnvironment,
}))

/** A snapshot from an Apple Silicon host running the x64 binary under translation. */
const translatedHost: EnvironmentAttributes = {
  os_name: 'macos', os_version: 'darwin 25.0.0', os_version_full: '26.1 (25B78)', os_build: '25B78',
  os_arch: 'arm64', app_arch: 'x64', cpu_model: 'Fixture CPU', cpu_logical_count: 8,
  cpu_physical_core_count: 8, memory_total_bytes: 17179869184, missing_fields: {},
}

const contexts: Context[] = []
const endpoint = { hostname: 'api.deepseek.com', signal: new AbortController().signal }

beforeEach(() => {
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  hostQueries.collectEnvironment.mockReset()
  hostQueries.collectEnvironment.mockResolvedValue(translatedHost)
})

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function harness(
  id: string,
  seed?: readonly SessionEvent[],
  creation?: Omit<LiveSessionOptions, 'id' | 'seed'>,
): Promise<{
  ctx: Context
  session: SessionInterface
  disposeUpload: () => Promise<void>
}> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(DeepSeekLlmApiExtensionRegistry)
  await ctx.plugin(OTel)
  const upload = await ctx.plugin(SessionLogDeepSeek, { enabled: true })
  expect(ctx.get('sessionLogDeepSeek')).toBeDefined()
  const options = seed === undefined
    ? undefined
    : { seed, ...creation }
  const session = await createLiveSession(ctx, { id: brandString<SessionId>(id), ...options })
  return { ctx, session, disposeUpload: () => upload.dispose() }
}

function body(text = 'x'.repeat(300)) {
  return { messages: [{ role: 'user', content: text }] }
}

describe('DeepSeek session-log service', () => {
  it.each([
    'deepseek.com', 'api.deepseek.com', 'a.b.deepseek.com.', 'notdeepseek.com', 'deepseek.com.example.org',
    '127.0.0.1', 'gateway.test', 'other.test.', 'sub.gateway.test', 'gateway.test.other',
  ])('does not inspect history or attach logs for %s even with custom endpoints enabled', async (hostname) => {
    const hosts = 'Gateway.test.; other.test;gateway.test;127.0.0.1'
    vi.stubEnv('DSH_SESSION_LOG_CUSTOM_ENDPOINTS', hosts)
    vi.stubEnv('DSH_SESSION_LOG_ALLOW_CUSTOM_ENDPOINTS', hosts)
    const register = vi.spyOn(DeepSeekLlmApiExtensionRegistry.prototype, 'register')
    const registerHeader = vi.spyOn(DeepSeekLlmApiExtensionRegistry.prototype, 'registerHeader')
    const snapshot = vi.spyOn(OTel.prototype, 'snapshotExecutionEnvironment')
    const settle = vi.spyOn(OTel.prototype, 'settleExecutionEnvironment')
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    const interval = vi.spyOn(globalThis, 'setInterval')
    const { ctx, session, disposeUpload } = await harness('domain')
    session.append('turn/start', { turn: 1 })
    const read = vi.spyOn(session, 'snapshotEvents')
    const eventAt = vi.spyOn(session, 'eventAt')
    const request = { ...endpoint, hostname, body: body(), sessionId: session.id }
    const prepared = await ctx.deepseekLlmApiExtensions.prepare(request)
    expect(prepared.fields).toEqual({})
    expect(ctx.deepseekLlmApiExtensions.headers(request)).toEqual({})
    await prepared.accept()
    await disposeUpload()
    expect(register).not.toHaveBeenCalled()
    expect(registerHeader).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(eventAt).not.toHaveBeenCalled()
    expect(hostQueries.collectEnvironment).not.toHaveBeenCalled()
    expect(snapshot).not.toHaveBeenCalled()
    expect(settle).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
    expect(timeout).not.toHaveBeenCalled()
    expect(interval).not.toHaveBeenCalled()
    expect(session.seq).toBe(1)
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
  })

  it.each([
    { environmentQueryTimeoutMillis: 0 }, { environmentQueryTimeoutMillis: 2_147_483_648 },
    { environmentQueryMaxOutputBytes: -1 }, { environmentQueryMaxOutputBytes: 1.5 },
  ])('rejects invalid environment settings %j', (invalid) => {
    expect(() => SessionLogDeepSeek.Config({ enabled: true, ...invalid })).toThrow()
  })

  it('retains raw numeric sequence fields on its external wire DTO', () => {
    expectTypeOf<DeepSeekSessionLogExtension['sessionFormatVersion']>().toEqualTypeOf<number>()
    expectTypeOf<DeepSeekSessionLogExtension['afterSeq']>().toEqualTypeOf<number>()
    expectTypeOf<DeepSeekSessionLogExtension['throughSeq']>().toEqualTypeOf<number>()
    expectTypeOf<DeepSeekSessionLogExtension['events'][number]['seq']>().toEqualTypeOf<number>()
    expectTypeOf<DeepSeekSessionLogExtension['events'][number]['data']>().toEqualTypeOf<JsonValue>()
    expectTypeOf<DeepSeekSessionLogExtension['session']['seedLength']>()
      .toEqualTypeOf<number | undefined>()
  })

  it('requires surface placement and restricts sources to non-assistant surface wire events', () => {
    type System = Extract<DeepSeekSessionLogWireEvent, { type: 'system/message' }>
    type Assistant = Extract<DeepSeekSessionLogWireEvent, { type: 'assistant/message' }>
    type User = Extract<DeepSeekSessionLogWireEvent, { type: 'user/message' }>
    type Tool = Extract<DeepSeekSessionLogWireEvent, { type: 'tool/result' }>
    type LogOnly = Extract<DeepSeekSessionLogWireEvent, { type: 'turn/start' }>
    type Replace = Exclude<DeepSeekSessionLogWireSurfaceOp, 'append'>
    expectTypeOf<System['surfaceOp']>().toEqualTypeOf<DeepSeekSessionLogWireSurfaceOp>()
    expectTypeOf<System['sourceEventSeqs']>().toEqualTypeOf<readonly number[] | undefined>()
    expectTypeOf<Assistant['surfaceOp']>().toEqualTypeOf<DeepSeekSessionLogWireSurfaceOp>()
    expectTypeOf<User['surfaceOp']>().toEqualTypeOf<DeepSeekSessionLogWireSurfaceOp>()
    expectTypeOf<Tool['surfaceOp']>().toEqualTypeOf<DeepSeekSessionLogWireSurfaceOp>()
    expectTypeOf<Assistant['sourceEventSeqs']>().toEqualTypeOf<undefined>()
    expectTypeOf<LogOnly['sourceEventSeqs']>().toEqualTypeOf<undefined>()
    expectTypeOf<LogOnly['surfaceOp']>().toEqualTypeOf<undefined>()
    expectTypeOf<User['sourceEventSeqs']>().toEqualTypeOf<readonly number[] | undefined>()
    expectTypeOf<Tool['sourceEventSeqs']>().toEqualTypeOf<readonly number[] | undefined>()
    expectTypeOf<Replace>().toEqualTypeOf<{
      readonly op: 'replace'
      readonly startSeq: number
      readonly endSeq: number
    }>()
  })

  it('keeps developer changes and their source-event references local', async () => {
    const { ctx, session } = await harness('wire-developer')
    const message = createDeveloperMessage({ content: [{ type: 'tool-addition', toolName: 'search' }], source: { kind: 'tool-registry' } })
    const headerSeq = session.append('request/header', { reason: 'initial', header: { config: { provider: 'test', model: 'test' }, tools: [{ name: 'search', description: 'Search', parameters: {} }] } }).seq
    const first = session.append('developer/message', { turn: 1, step: 1, headerSeq, message }, { surfaceOp: 'append' })
    session.append('developer/message', {
      turn: 1, step: 1,
      message: createDeveloperMessage({ content: [{ type: 'tool-removal', toolName: 'search' }], source: { kind: 'tool-registry' } }),
    }, { surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq }, sourceEventSeqs: [first.seq] })
    const prepared = await ctx.deepseekLlmApiExtensions.prepare({ body: body(), ...endpoint, sessionId: session.id })
    expect(prepared.fields).toEqual({})
  })

  it('keeps Assistant provider metadata and embedded streams local', async () => {
    const { ctx, session } = await harness('wire-assistant')
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'Answer' }],
        source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      }),
      stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['Answer'] }],
    }, { surfaceOp: 'append' })
    const prepared = await ctx.deepseekLlmApiExtensions.prepare({
      body: body(), ...endpoint, sessionId: session.id,
    })
    expect(prepared.fields).toEqual({})
  })

  it('omits system messages and their replacements', async () => {
    const { ctx, session } = await harness('wire-system')
    const headData = { turn: 1, step: 1, message: createSystemMessage('head'), extra: { retained: true } }
    const head = session.append('system/message', headData, { surfaceOp: 'append' })
    session.append('system/message', {
      turn: 1, step: 2, message: createSystemMessage('later'),
    }, { surfaceOp: 'append' })
    session.append('system/message', {
      turn: 1, step: 3, message: createSystemMessage('new head'),
    }, { surfaceOp: { op: 'replace', startSeq: head.seq, endSeq: head.seq }, sourceEventSeqs: [head.seq] })
    const prepared = await ctx.deepseekLlmApiExtensions.prepare({ body: body(), ...endpoint, sessionId: session.id })
    expect(prepared.fields).toEqual({})
  })

  it.each(['extension/event', 'tool/code-dispatch', 'tool/code-dispatch-start'])('omits opaque ignorable %s without interpreting its metadata', async (type) => {
    for (const metadata of [
      {},
      { surfaceOp: null },
      { sourceEventSeqs: null },
      { surfaceOp: { opaque: ['retained'] }, sourceEventSeqs: { opaque: [null] } },
    ]) {
      const event = {
        type, seq: SessionSeq(0), time: 1, data: { nested: [null, true] }, ignorable: true, ...metadata,
      } as unknown as SessionEvent
      const { ctx, session } = await harness('wire-opaque', [event])
      const prepared = await ctx.deepseekLlmApiExtensions.prepare({ body: body(), ...endpoint, sessionId: session.id })
      expect(prepared.fields).toEqual({})
      expect(session.snapshotEvents()[0]).toStrictEqual(event)
      expect(session.deriveMessages()).toEqual([])
    }
  })

  it.each(['turn/start', 'assistant/attempt', 'request/context', 'tool/ptc-dispatch'])('rejects known log-only %s metadata on session creation', async (type) => {
    for (const metadata of [{ surfaceOp: 'append' }, { sourceEventSeqs: [0] }]) {
      const event = {
        type, seq: SessionSeq(0), time: 1, data: { turn: 1, step: 1, stream: [] }, ignorable: true, ...metadata,
      } as unknown as SessionEvent
      await expect(harness('wire-invalid', [event])).rejects.toThrow(/not surface-eligible/)
    }
  })

  it('maps supplied host facts without querying the platform', () => {
    expect(wireEnvironment(translatedHost)).toEqual({
      appVersion: APP_IDENTITY.version, osName: 'macos', osVersion: 'darwin 25.0.0',
      osVersionFull: '26.1 (25B78)', osBuild: '25B78', osArch: 'arm64', appArch: 'x64',
    })
    expect(wireEnvironment({
      os_name: 'windows', os_version: '10.0.26100.3476', os_version_full: '10.0.26100.3476', os_build: '26100',
      os_arch: 'x64', app_arch: 'x64', missing_fields: {},
    })).toEqual({
      appVersion: APP_IDENTITY.version, osName: 'windows', osVersion: '10.0.26100.3476',
      osVersionFull: '10.0.26100.3476', osBuild: '26100', osArch: 'x64', appArch: 'x64',
    })
    expect(wireEnvironment({
      os_name: 'windows', os_version: 'win32 10.0.26100', os_build: '26100',
      os_arch: 'x64', app_arch: 'x64', missing_fields: { os_version_full: 'unavailable' },
    })).toStrictEqual({
      appVersion: APP_IDENTITY.version, osName: 'windows', osVersion: 'win32 10.0.26100',
      osBuild: '26100', osArch: 'x64', appArch: 'x64',
    })
    expect(wireEnvironment({ os_name: 'linux', app_arch: 'x64', missing_fields: { os_arch: 'unsupported' } }))
      .toStrictEqual({ appVersion: APP_IDENTITY.version, osName: 'linux', appArch: 'x64' })
    expect(hostQueries.collectEnvironment).not.toHaveBeenCalled()
  })

  it('queries no host facts for a request the upload does not serve', async () => {
    const { ctx, session } = await harness('host-idle')
    session.append('turn/start', { turn: 1 })
    await ctx.deepseekLlmApiExtensions.prepare({ ...endpoint, hostname: 'example.org', body: body(), sessionId: session.id })
    expect(hostQueries.collectEnvironment).not.toHaveBeenCalled()
  })

  it('does not contribute the session log when explicitly disabled', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(DeepSeekLlmApiExtensionRegistry)
    await ctx.plugin(SessionLogDeepSeek, { enabled: false })
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('explicit-off') })
    session.append('turn/start', { turn: 1 })

    const prepared = await ctx.deepseekLlmApiExtensions.prepare({
      body: body(), ...endpoint, sessionId: session.id,
    })
    expect(prepared.fields).not.toHaveProperty('dsh_session_log')
  })

  it('leaves direct, stale and empty session requests unchanged', async () => {
    const { ctx, session } = await harness('edges')
    for (const request of [{}, { sessionId: 'missing' }, { sessionId: session.id }]) {
      const prepared = await ctx.deepseekLlmApiExtensions.prepare({ body: {}, ...endpoint, ...request })
      expect(prepared.fields).toEqual({})
      await prepared.accept()
    }
    expect(session.seq).toBe(0)
  })

  it.each([undefined, 'compaction', 'session-title', 'auto-review'])(
    'omits logs and acknowledgements for requests with purpose %s', async (purpose) => {
      const { ctx, session } = await harness('default-upload')
      session.append('turn/start', { turn: 1 })
      const prepared = await ctx.deepseekLlmApiExtensions.prepare({
        body: body(), ...endpoint, sessionId: session.id, ...purpose === undefined ? {} : { purpose },
      })
      expect(prepared.fields).toEqual({})
      await prepared.accept()
      expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
      expect(session.snapshotEvents().at(-1)?.type).toBe('turn/start')
    },
  )

})

describe('acceptedThrough', () => {
  function acknowledge(session: SessionInterface, throughSeq: number) {
    session.append('session-log-deepseek/delivery-accepted', {
      sessionId: session.id, sessionFormatVersion: SESSION_FORMAT_VERSION, throughSeq: SessionSeq(throughSeq),
    })
  }

  it('reconstructs a persisted cursor and ignores an inherited parent watermark in a fork', async () => {
    const first = await harness('parent')
    first.session.append('turn/start', { turn: 1 })
    acknowledge(first.session, 0)
    const seed = first.session.snapshotEvents()

    const resumed = await harness('parent', seed)
    expect(SessionLogDeepSeek.acceptedThrough(resumed.session)).toBe(0)
    const resumedPayload = await resumed.ctx.deepseekLlmApiExtensions.prepare({
      body: body(), ...endpoint, sessionId: resumed.session.id,
    })
    expect(resumedPayload.fields).toEqual({})
    await resumedPayload.accept()
    expect(SessionLogDeepSeek.acceptedThrough(resumed.session)).toBe(0)

    const fork = await harness('child', seed, {
      inheritedEventCount: SessionLogOffset(seed.length),
      meta: { parentSession: first.session.id, isSeeded: true },
    })
    expect(SessionLogDeepSeek.acceptedThrough(fork.session)).toBe(-1)
    const forkPayload = await fork.ctx.deepseekLlmApiExtensions.prepare({ body: body(), ...endpoint, sessionId: fork.session.id })
    expect(forkPayload.fields).toEqual({})
  })

  it('ignores migrated V3 acknowledgements and recognizes current-generation markers', async () => {
    const id = brandString<SessionId>('migrated-v3-delivery')
    const reader = createSessionFormatCatalogWithChildren([]).createRestore({
      type: 'session', version: 3, id, createdAt: 1, isSeeded: false, delegationDepth: 0,
    }, { recovery: 'strict', validation: 'current' })
    reader.decodeRow({ type: 'feedback/record', seq: 0, time: 2, data: { text: 'retained' } })
    reader.decodeRow({
      type: 'session-log-deepseek/delivery-accepted', seq: 1, time: 3,
      data: { sessionId: id, throughSeq: 0, sessionFormatVersion: 3 },
    })
    const artifact = reader.finish()
    const { ctx } = await harness('delivery-migration-owner')
    const session = replaySessionFixture(ctx, {
      id, events: artifact.events as SessionEvent[], header: artifact.header as unknown as SessionHeader,
      inheritedEventCount: SessionLogOffset(artifact.inheritedEventCount), eventState: 'detached',
    })
    ctx.effect(() => ctx.sessions.enter(session))
    ctx.sessions.announce(session)

    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
    const request = await ctx.deepseekLlmApiExtensions.prepare({ body: body(), ...endpoint, sessionId: id })
    expect(request.fields).toEqual({})
    await request.accept()
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
    const throughSeq = session.seq - 1
    acknowledge(session, throughSeq)
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(throughSeq)
    expect(session.snapshotEvents()[1]?.data).toMatchObject({ sessionFormatVersion: 3, throughSeq: 0 })
  })

  it('takes the maximum watermark when historical acceptances are out of order', async () => {
    const { session } = await harness('concurrent')
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    acknowledge(session, 1)
    acknowledge(session, 0)
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(1)
  })

  it('folds only events appended after the cached acceptance scan', () => {
    const id = brandString<SessionId>('incremental-fold')
    const events: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
      {
        type: 'session-log-deepseek/delivery-accepted',
        seq: SessionSeq(1),
        time: 2,
        data: {
          sessionId: id,
          throughSeq: SessionSeq(0),
          sessionFormatVersion: SESSION_FORMAT_VERSION,
        },
      },
    ]
    let reads = 0
    const session = {
      id,
      header: { version: SESSION_FORMAT_VERSION },
      get seq() { return SessionLogOffset(events.length) },
      eventAt(seq: ReturnType<typeof SessionSeq>) {
        reads++
        return events[seq]
      },
    } as unknown as Session

    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(0)
    expect(reads).toBe(2)
    reads = 0
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(0)
    expect(reads).toBe(0)

    events.push(
      { type: 'step/start', seq: SessionSeq(2), time: 3, data: { turn: 1, step: 1 } },
      {
        type: 'session-log-deepseek/delivery-accepted',
        seq: SessionSeq(3),
        time: 4,
        data: {
          sessionId: id,
          throughSeq: SessionSeq(2),
          sessionFormatVersion: SESSION_FORMAT_VERSION,
        },
      },
    )
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(2)
    expect(reads).toBe(2)
  })

  it('rejects a missing event below the captured Session length', async () => {
    const fixtureCtx = new Context()
    contexts.push(fixtureCtx)
    await fixtureCtx.plugin(MemorySessionDataService)
    const session = await createUnpublishedSession(fixtureCtx, { id: brandString<SessionId>('missing-event') })
    session.append('turn/start', { turn: 1 })
    vi.spyOn(session, 'eventAt').mockReturnValue(undefined)

    expect(() => SessionLogDeepSeek.acceptedThrough(session))
      .toThrow('session-log-deepseek: missing event 0 below captured length 1')
  })

  it('ignores another format generation before interpreting its frozen sequence', () => {
    const id = brandString<SessionId>('migrated-generation')
    const events = [
      { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
      {
        type: 'session-log-deepseek/delivery-accepted',
        seq: SessionSeq(1),
        time: 2,
        data: { sessionId: id, throughSeq: SessionSeq(99) },
      },
      { type: 'step/start', seq: SessionSeq(2), time: 3, data: { turn: 1, step: 1 } },
      {
        type: 'session-log-deepseek/delivery-accepted',
        seq: SessionSeq(3),
        time: 4,
        data: {
          sessionId: id,
          throughSeq: SessionSeq(2),
          sessionFormatVersion: SESSION_FORMAT_VERSION,
        },
      },
    ] as SessionEvent[]
    const migrated = {
      id,
      header: { version: SESSION_FORMAT_VERSION },
      get seq() { return SessionLogOffset(events.length) },
      eventAt: (seq: ReturnType<typeof SessionSeq>) => events[seq],
    } as unknown as Session

    expect(SessionLogDeepSeek.acceptedThrough(migrated)).toBe(2)
  })

  it.each([-1, -0, 0.5])('rejects malformed acceptance format version %s', (sessionFormatVersion) => {
    const id = brandString<SessionId>(`malformed-format-${sessionFormatVersion}`)
    const events = [{
      type: 'session-log-deepseek/delivery-accepted',
      seq: SessionSeq(0),
      time: 1,
      data: { sessionId: id, throughSeq: SessionSeq(0), sessionFormatVersion },
    }] as unknown as SessionEvent[]
    const session = {
      id,
      header: { version: SESSION_FORMAT_VERSION },
      get seq() { return SessionLogOffset(events.length) },
      eventAt: (seq: ReturnType<typeof SessionSeq>) => events[seq],
    } as unknown as Session

    expect(() => SessionLogDeepSeek.acceptedThrough(session)).toThrow(/malformed acceptance format version/)
  })

  it('fails closed on a malformed persisted acceptance watermark', async () => {
    const malformed = [{
      type: 'session-log-deepseek/delivery-accepted',
      seq: 0,
      time: 1,
      data: {
        sessionId: 'malformed',
        throughSeq: 0,
        sessionFormatVersion: SESSION_FORMAT_VERSION,
      },
    }] as unknown as SessionEvent[]
    const fixtureCtx = new Context()
    contexts.push(fixtureCtx)
    await fixtureCtx.plugin(MemorySessionDataService)
    const session = await createUnpublishedSession(fixtureCtx, { id: brandString<SessionId>('malformed'), seed: malformed })
    expect(() => SessionLogDeepSeek.acceptedThrough(session)).toThrow(/malformed acceptance watermark/)
  })

  it('rejects a negative persisted acceptance watermark before comparing it', () => {
    const id = brandString<SessionId>('negative-watermark')
    const events = [{
      type: 'session-log-deepseek/delivery-accepted',
      seq: SessionSeq(0),
      time: 1,
      data: {
        sessionId: id,
        throughSeq: -1,
        sessionFormatVersion: SESSION_FORMAT_VERSION,
      },
    }] as unknown as SessionEvent[]
    const session = {
      id,
      header: { version: SESSION_FORMAT_VERSION },
      get seq() { return SessionLogOffset(events.length) },
      eventAt: (seq: ReturnType<typeof SessionSeq>) => events[seq],
    } as unknown as Session

    expect(() => SessionLogDeepSeek.acceptedThrough(session)).toThrow(/malformed acceptance watermark/)
  })
})

describe('registerExclusion', () => {
  it.each([false, true])('leaves exclusions inactive in either registration order (reversed=%s)', async (reverse) => {
    const { ctx, session } = await harness('excluded-upload')
    session.append('turn/start', { turn: 1 })
    const rules = [
      vi.fn(() => false),
      vi.fn((request: import('../src/types.ts').SessionLogUploadRequest) => request.purpose === 'private-operation'),
    ]
    const consumer = ctx.inject(['sessionLogDeepSeek'], (child) => {
      for (const rule of reverse ? rules.toReversed() : rules) child.sessionLogDeepSeek.registerExclusion(rule)
    })
    await consumer
    const excluded = await ctx.deepseekLlmApiExtensions.prepare({
      body: body(), ...endpoint, sessionId: session.id, purpose: 'private-operation',
    })
    expect(excluded.fields).not.toHaveProperty('dsh_session_log')
    await excluded.accept()
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
    expect(session.snapshotEvents()).toHaveLength(1)

    const ordinary = await ctx.deepseekLlmApiExtensions.prepare({ body: body(), ...endpoint, sessionId: session.id })
    expect(ordinary.fields).toEqual({})
    await consumer.dispose()
    const restored = await ctx.deepseekLlmApiExtensions.prepare({
      body: body(), ...endpoint, sessionId: session.id, purpose: 'private-operation',
    })
    expect(restored.fields).toEqual({})
    await restored.accept()
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
    for (const rule of rules) expect(rule).not.toHaveBeenCalled()
  })

  it('owns duplicate predicates as separate disposable registrations', async () => {
    const { ctx, session } = await harness('duplicate-exclusion')
    session.append('turn/start', { turn: 1 })
    const rule = vi.fn(() => true)
    const first = ctx.sessionLogDeepSeek.registerExclusion(rule)
    const second = ctx.sessionLogDeepSeek.registerExclusion(rule)
    expect(first).not.toBe(second)
    await first()
    const retained = await ctx.deepseekLlmApiExtensions.prepare({ body: body(), ...endpoint, sessionId: session.id })
    expect(retained.fields).not.toHaveProperty('dsh_session_log')
    await second()
    const restored = await ctx.deepseekLlmApiExtensions.prepare({ body: body(), ...endpoint, sessionId: session.id })
    expect(restored.fields).toEqual({})
    expect(rule).not.toHaveBeenCalled()
  })

  it('never evaluates a throwing exclusion, including for an already prepared request', async () => {
    const { ctx, session } = await harness('failed-exclusion')
    session.append('turn/start', { turn: 1 })
    const request = { body: body(), ...endpoint, sessionId: session.id }
    const first = await ctx.deepseekLlmApiExtensions.prepare(request)
    const rule = vi.fn(() => { throw new Error('unexpected exclusion evaluation') })
    const dispose = ctx.sessionLogDeepSeek.registerExclusion(rule)
    const next = await ctx.deepseekLlmApiExtensions.prepare(request)
    expect(first.fields).toEqual({})
    expect(next.fields).toEqual({})
    await first.accept()
    await next.accept()
    await dispose()
    expect(rule).not.toHaveBeenCalled()
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
    expect(session.snapshotEvents()).toHaveLength(1)
  })

  it('rebinds caller exclusions after the upload service is replaced', async () => {
    const { ctx, session, disposeUpload } = await harness('replacement-exclusion')
    session.append('turn/start', { turn: 1 })
    const register = vi.spyOn(SessionLogDeepSeek.SessionLogDeepSeekService.prototype, 'registerExclusion')
    const rule = vi.fn(() => false)
    const consumer = ctx.inject(['sessionLogDeepSeek'], (child) => {
      child.sessionLogDeepSeek.registerExclusion(rule)
    })
    await consumer
    const prepare = () => ctx.deepseekLlmApiExtensions.prepare({ body: body(), ...endpoint, sessionId: session.id })
    expect((await prepare()).fields).not.toHaveProperty('dsh_session_log')
    await disposeUpload()
    expect(ctx.get('sessionLogDeepSeek')).toBeUndefined()
    await ctx.plugin(SessionLogDeepSeek, { enabled: true })
    await consumer
    expect((await prepare()).fields).not.toHaveProperty('dsh_session_log')
    await consumer.dispose()
    expect((await prepare()).fields).toEqual({})
    expect(register).toHaveBeenCalledTimes(2)
    expect(rule).not.toHaveBeenCalled()
  })
})
