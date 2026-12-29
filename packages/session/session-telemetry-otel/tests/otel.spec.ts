import { createLiveSession, createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import OTel from '@deepseek-ai/dsh-otel'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as identity from '@deepseek-ai/dsh-anonymous-user-id'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { recordFeedback } from '@deepseek-ai/dsh-command-feedback'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import {
  buildForkSeed, type SessionId, SessionLogOffset, SessionSeq,
} from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import MessageFeedbackService from '@deepseek-ai/dsh-message-feedback'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import OpenTelemetrySessionBackend, { Config, DEFAULT_TELEMETRY_MODE, SessionTelemetryMode } from '../src/index.ts'
import { SessionLogBatcher } from '../src/batch.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const servers: Server[] = []
const contexts: Context[] = []

beforeEach(() => {
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  vi.spyOn(identity, 'getOrCreateAnonymousUserId').mockReturnValue(brandString<identity.AnonymousUserId>('fixture-id'))
})

afterEach(async () => {
  try {
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
    for (const server of servers.splice(0)) {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    }
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  }
})

async function mockCollector() {
  const captures: string[] = []
  const server = createServer((request, response) => {
    captures.push(request.url ?? '')
    request.resume()
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  })
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { url: `http://127.0.0.1:${address.port}/v1/logs`, captures }
}

async function context() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(OTel)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  return ctx
}

describe('OpenTelemetrySessionBackend', () => {
  it.each([
    {}, { mode: SessionTelemetryMode.DISABLED }, { mode: SessionTelemetryMode.FEEDBACK_ONLY },
  ])('keeps sharing disabled for %j through feedback, direct emits and shutdown', async (config) => {
    const { url, captures } = await mockCollector()
    const ctx = await context()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('disabled') })
    const reporter = vi.spyOn(OTel.prototype, 'createSessionLogReporter')
    const eventReporter = vi.spyOn(OTel.prototype, 'createEventReporter')
    const push = vi.spyOn(SessionLogBatcher.prototype, 'push')
    const redact = vi.fn()
    ctx.on('session-telemetry/record', (_record, next) => {
      redact()
      return next()
    })
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    const interval = vi.spyOn(globalThis, 'setInterval')
    const fiber = await ctx.plugin(OpenTelemetrySessionBackend, {
      ...config, exporter: { url, headers: { 'x-channel': 'test' } },
      processor: { maxExportBatchSize: 1, scheduledDelayMillis: 1 },
      maxBatchEvents: 1, batchDelayMillis: 1,
    })
    const backend = ctx.sessionTelemetry
    expect(backend.sharing).toBe('disabled')
    expect(backend.flush === undefined).toBe(true)
    session.append('request/header', { header: { config: { provider: 'deepseek-official', model: 'm' } }, reason: 'initial' })
    session.append('turn/start', { turn: 1 })
    recordFeedback(session, { text: 'first report' })
    recordFeedback(session, { text: 'second report' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    ctx.emit('session/event', session, {
      type: 'feedback/record', seq: SessionSeq(session.seq), time: Date.now(), data: { text: 'not committed' },
    })
    backend.emit({
      channel: 'ledger', time: Date.now(), severity: 'warn',
      attributes: { 'session.id': session.id, 'event.type': 'direct', 'event.seq': 99 },
      body: { mustStayLocal: true },
    })
    backend.emit({ channel: 'ops', time: 0, severity: 'info', attributes: { 'telemetry.op': 'shutdown' }, body: null })
    await expect(backend.shutdown()).resolves.toBeUndefined()
    await expect(backend.shutdown()).resolves.toBeUndefined()
    await fiber.dispose()
    expect(ctx.get('sessionTelemetry')).toBeUndefined()
    recordFeedback(session, { text: 'after disposal' })
    expect(redact).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
    expect(reporter).not.toHaveBeenCalled()
    expect(eventReporter).not.toHaveBeenCalled()
    expect(identity.getOrCreateAnonymousUserId).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
    expect(timeout).not.toHaveBeenCalled()
    expect(interval).not.toHaveBeenCalled()
    expect(captures).toEqual([])
  })

  it('keeps direct construction local even with an exporter and explicit feedback', async () => {
    const { url, captures } = await mockCollector()
    const ctx = await context()
    try {
      new OpenTelemetrySessionBackend(ctx, {
        exporter: { url },
        batchDelayMillis: 10,
        processor: { scheduledDelayMillis: 1 },
      })
      const session = await createLiveSession(ctx, { id: brandString<SessionId>('direct-default'), meta: {} })
      session.append('request/header', { header: { config: { provider: 'deepseek-official', model: 'mock' } }, reason: 'initial' })
      session.append('turn/start', { turn: 1 })
      expect(ctx.sessionTelemetry.sharing).toBe('disabled')
      expect(captures).toEqual([])
      recordFeedback(session, { text: 'explicit report' })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await ctx.sessionTelemetry.shutdown()
      expect(captures).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('OpenTelemetrySessionBackend route and feedback', () => {
  it.each(['deepseek-official', 'mock', undefined])('keeps new text feedback local across provider changes from %s', async (provider) => {
    const { url, captures } = await mockCollector()
    const ctx = new Context()
    await ctx.plugin(OTel)
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(MemorySessionDataService)
      await ctx.plugin(OpenTelemetrySessionBackend, {
        mode: SessionTelemetryMode.FEEDBACK_ONLY, exporter: { url }, batchDelayMillis: 10, processor: { scheduledDelayMillis: 1 },
      })
      const session = await createLiveSession(ctx, { id: brandString<SessionId>('text-feedback') })
      if (provider !== undefined) session.append('request/header', { header: { config: { provider, model: 'm' } }, reason: 'initial' })
      session.append('turn/start', { turn: 1 })
      expect(captures).toEqual([])
      recordFeedback(session, { text: 'explicit report' })
      expect(session.snapshotEvents().at(-1)?.type).toBe('feedback/record')
      expect(captures).toEqual([])
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      session.append('request/header', { header: { config: { provider: 'deepseek-official', model: 'm' } }, reason: 'change' })
      await ctx.sessionTelemetry.shutdown()
      expect(captures).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not upload ordinary events, inherited feedback, new/open/resume/fork or HMR', async () => {
    const { url, captures } = await mockCollector()
    const ctx = new Context()
    await ctx.plugin(OTel)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    const donor = await createUnpublishedSession(ctx, { id: brandString<SessionId>('stored-feedback') })
    recordFeedback(donor, { text: 'old feedback is not a submission' })
    const restored = await createLiveSession(ctx, { id: donor.id, seed: donor.snapshotEvents(), meta: donor.header })
    try {
      const first = await ctx.plugin(OpenTelemetrySessionBackend, { mode: SessionTelemetryMode.FEEDBACK_ONLY, exporter: { url } })
      const session = await createLiveSession(ctx, { id: brandString<SessionId>('ordinary') })
      session.append('turn/start', { turn: 1 })
      for (const provider of ['mock', 'deepseek-official']) {
        session.append('model/selection', { provider, model: 'm' })
        session.append('request/header', { header: { config: { provider, model: 'm' } }, reason: 'change' })
      }
      const inheritedEvents = restored.snapshotEvents()
      const cut = inheritedEvents.at(-1)!.seq
      const child = await createLiveSession(ctx, {
        id: brandString<SessionId>('child'),
        seed: buildForkSeed(inheritedEvents, cut),
        inheritedEventCount: SessionLogOffset(cut + 1),
        meta: { ...restored.header.cwd === undefined ? {} : { cwd: restored.header.cwd }, isSeeded: true },
      })
      const inherited = child.snapshotEvents().find(event => event.type === 'feedback/record')!
      ctx.emit('session/event', child, inherited)
      const opened = await createLiveSession(ctx, { id: brandString<SessionId>('opened'), seed: donor.snapshotEvents() })
      ctx.emit('session/created', opened)
      await first.dispose()
      await ctx.plugin(OpenTelemetrySessionBackend, { mode: SessionTelemetryMode.FEEDBACK_ONLY, exporter: { url } })
    } finally {
      await ctx.fiber.dispose()
    }
    expect(captures).toEqual([])
  })

  it.each(['deepseek-official', 'mock', undefined])('keeps live ratings, edits and withdrawals local for %s', async (provider) => {
    const { url, captures } = await mockCollector()
    const root = mkdtempSync(join(tmpdir(), 'dsh-otel-live-'))
    const ctx = new Context()
    await ctx.plugin(OTel)
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(MemorySessionDataService)
      await ctx.plugin(JsonlPersistence, { root, compression: 'none' })
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(MessageFeedbackService, { maxNoteBytes: 1024 })
      await ctx.plugin(OpenTelemetrySessionBackend, {
        mode: SessionTelemetryMode.FEEDBACK_ONLY, exporter: { url }, batchDelayMillis: 10, processor: { scheduledDelayMillis: 1 },
      })
      const session = await createLiveSession(ctx, { id: brandString<SessionId>('live-ratings') })
      const handle = await ctx.sessionPersistence.create(session.header)
      try {
        session.append('turn/start', { turn: 1 })
        session.append('step/start', { turn: 1, step: 1 })
        if (provider !== undefined) session.append('request/header', { header: { config: { provider, model: 'm' } }, reason: 'initial' })
        const message = createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: { provider: provider ?? 'mock', model: 'm' } })
        session.append('assistant/message', { message, stream: [], turn: 1, step: 1 }, { surfaceOp: 'append' })
        session.append('step/end', { turn: 1, step: 1 })
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        const request = { messageId: message.id, rating: 'positive' as const, ifVersion: null }
        const before = session.seq
        expect((await ctx.messageFeedback.put({ sessionId: session.id, ...request, note: ' ' })).ok).toBe(false)
        expect(session.seq).toBe(before)
        expect(captures).toEqual([])
        const put = await ctx.messageFeedback.put({ sessionId: session.id, ...request })
        if (!put.ok) throw new Error('live put failed')
        expect(session.snapshotEvents().at(-1)?.type).toBe('feedback/message-put')
        expect(captures).toEqual([])
        const throughPut = session.seq
        await ctx.messageFeedback.put({ sessionId: session.id, ...request, ifVersion: put.value.version })
        expect((await ctx.messageFeedback.put({ sessionId: session.id, ...request })).ok).toBe(false)
        expect(session.seq).toBe(throughPut)
        const edit = await ctx.messageFeedback.put({ sessionId: session.id, ...request, ifVersion: put.value.version, note: 'edited note' })
        if (!edit.ok) throw new Error('live note failed')
        expect(session.snapshotEvents().at(-1)?.type).toBe('feedback/message-put')
        expect(captures).toEqual([])
        session.append('turn/start', { turn: 2 })
        await ctx.messageFeedback.delete({ sessionId: session.id, messageId: message.id, ifVersion: edit.value.version })
        expect(session.snapshotEvents().at(-1)?.type).toBe('feedback/message-delete')
        const throughDelete = session.seq
        await ctx.messageFeedback.delete({ sessionId: session.id, messageId: message.id, ifVersion: edit.value.version })
        expect(session.seq).toBe(throughDelete)
        await ctx.sessionTelemetry.shutdown()
        expect(captures).toEqual([])
      } finally {
        await handle.close()
      }
    } finally {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

})

describe('OpenTelemetrySessionBackend config fails loud', () => {
  it('exposes modes through the nominal enum', () => {
    expectTypeOf<Config['mode']>().toEqualTypeOf<SessionTelemetryMode | undefined>()
    expectTypeOf<'FULL'>().not.toExtend<SessionTelemetryMode>()
    expectTypeOf<SessionTelemetryMode.FEEDBACK_ONLY>().toExtend<SessionTelemetryMode>()
    expect(Object.values(SessionTelemetryMode)).toEqual(['FEEDBACK_ONLY', 'DISABLED'])
    expect(() => Config({ mode: 'FULL' } as unknown as Config)).toThrow()
    expect(DEFAULT_TELEMETRY_MODE).toBe(SessionTelemetryMode.DISABLED)
    expect(Config({}).mode).toBe(DEFAULT_TELEMETRY_MODE)
  })

  it.each([
    [{ mode: 'INVALID' }, /INVALID/],
    [{ mode: 'FULL' }, /FULL/],
    [{ recordFormat: 'per-batch' }, /recordFormat is no longer supported/],
    [{ maxRequestBytes: 0 }, /maxRequestBytes/],
    [{ maxRequestBytes: 4_000_001 }, /maxRequestBytes/],
    [{ maxRequestBytes: 1.5 }, /maxRequestBytes/],
    [{ environmentQueryTimeoutMillis: 0 }, /environmentQueryTimeoutMillis/],
    [{ environmentQueryTimeoutMillis: 1.5 }, /environmentQueryTimeoutMillis/],
    [{ environmentQueryMaxOutputBytes: 0 }, /environmentQueryMaxOutputBytes/],
    [{ environmentQueryMaxOutputBytes: 2_147_483_648 }, /environmentQueryMaxOutputBytes/],
    [{ maxBatchEvents: 0 }, /maxBatchEvents/],
    [{ maxBatchEvents: 1.5 }, /maxBatchEvents/],
    [{ maxBatchBytes: 0 }, /maxBatchBytes/],
    [{ maxBatchBytes: 0.5 }, /maxBatchBytes/],
    [{ batchDelayMillis: 0 }, /batchDelayMillis/],
    [{ batchDelayMillis: 1.5 }, /batchDelayMillis/],
    [{ batchDelayMillis: 2_147_483_648 }, /batchDelayMillis/],
  ])('rejects invalid plugin configuration %j before exposing the service', async (overrides, message) => {
    const ctx = await context()
    const config = { mode: SessionTelemetryMode.FEEDBACK_ONLY, ...overrides } as Config
    await expect(ctx.plugin(OpenTelemetrySessionBackend, config)).rejects.toThrow(message)
    expect(ctx.get('sessionTelemetry')).toBeUndefined()
  })

  it.each(['INVALID', 'FULL'])('rejects direct mode %s before reading transport config', async (mode) => {
    const ctx = await context()
    let exporterRead = false
    const config = {
      mode,
      get exporter() {
        exporterRead = true
        throw new Error('transport config was read')
      },
    } as unknown as Config

    expect(() => new OpenTelemetrySessionBackend(ctx, config)).toThrow(`unsupported mode "${mode}"`)
    expect(exporterRead).toBe(false)
  })

  it.each([SessionTelemetryMode.FEEDBACK_ONLY, SessionTelemetryMode.DISABLED])(
    'rejects direct recordFormat in mode %s', async (mode) => {
      const ctx = await context()
      const config = { mode, recordFormat: 'per-batch' }
      expect(() => new OpenTelemetrySessionBackend(ctx, config)).toThrow('recordFormat is no longer supported')
      expect(ctx.get('sessionTelemetry')).toBeUndefined()
    },
  )

  it('accepts feedback-only configuration without an exporter and stays disabled', async () => {
    const ctx = await context()
    const reporter = vi.spyOn(OTel.prototype, 'createSessionLogReporter')
    await ctx.plugin(OpenTelemetrySessionBackend, { mode: SessionTelemetryMode.FEEDBACK_ONLY })
    expect(ctx.sessionTelemetry.sharing).toBe('disabled')
    await expect(ctx.sessionTelemetry.shutdown()).resolves.toBeUndefined()
    expect(reporter).not.toHaveBeenCalled()
  })

  it('accepts the default batch ceiling against the default request ceiling', async () => {
    const ctx = await context()
    const config = {
      mode: SessionTelemetryMode.FEEDBACK_ONLY,
      exporter: { url: 'http://127.0.0.1:1/v1/logs' },
    } as Config

    expect(() => new OpenTelemetrySessionBackend(ctx, config)).not.toThrow()
    expect(ctx.sessionTelemetry.sharing).toBe('disabled')
  })

  it.each([SessionTelemetryMode.DISABLED, SessionTelemetryMode.FEEDBACK_ONLY])('does not read transport settings in mode %s', async (mode) => {
    const ctx = await context()
    const transportRead = vi.fn(() => {
      throw new Error('transport config was read')
    })
    const config = {
      mode,
      get exporter() {
        return transportRead()
      },
      get processor() {
        return transportRead()
      },
      get shutdownTimeoutMillis() {
        return transportRead()
      },
    } as Config

    new OpenTelemetrySessionBackend(ctx, config)
    expect(transportRead).not.toHaveBeenCalled()
    expect(ctx.sessionTelemetry.sharing).toBe('disabled')
  })
})

describe('dsh-session-telemetry-otel real-load-path guard', () => {
  it('keeps the Service class with inject/Config through unwrapExports', async () => {
    const module = await import('../src/index.ts')
    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(module) as typeof OpenTelemetrySessionBackend
    expect(unwrapped).toBe(OpenTelemetrySessionBackend)
    expect(unwrapped.inject).toEqual(['sessions', 'otel'])
    expect(typeof unwrapped.Config).toBe('function')
  })

  it('boots through the unwrapped class and registers ctx.sessionTelemetry', async () => {
    const { url, captures } = await mockCollector()
    const module = await import('../src/index.ts')
    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(module) as Parameters<Context['plugin']>[0]
    const ctx = await context()
    const fiber = await ctx.plugin(unwrapped, { mode: SessionTelemetryMode.FEEDBACK_ONLY, exporter: { url } })
    expect(ctx.sessionTelemetry).toBeInstanceOf(OpenTelemetrySessionBackend)
    expect(ctx.sessionTelemetry.sharing).toBe('disabled')
    await fiber.dispose()
    expect(captures).toEqual([])
  })
})

it('keeps oversized records local without failing feedback or attempting batch delivery', async () => {
  const { url, captures } = await mockCollector()
  const ctx = new Context()
  await ctx.plugin(OTel)
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    const push = vi.spyOn(SessionLogBatcher.prototype, 'push')
    const fiber = await ctx.plugin(OpenTelemetrySessionBackend, {
      mode: SessionTelemetryMode.FEEDBACK_ONLY, exporter: { url }, maxRequestBytes: 4098, maxBatchBytes: 1,
    })
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('oversized') })
    expect(() => { recordFeedback(session, { text: 'feedback remains local '.repeat(1000) }) }).not.toThrow()
    await fiber.dispose()
    expect(captures).toEqual([])
    expect(push).not.toHaveBeenCalled()
  } finally {
    await ctx.fiber.dispose()
  }
})
