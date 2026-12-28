/** Owner-only Session deletion through Typert, the live registries and disposable JSONL stores. */

import { appendFile, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type AgentHandle, type AgentStartRequest } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import {
  createInboxStub, mountAgentLoopTestDependencies, prepareStoredSession, registerTestAgent,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import type { PeerId, PeerScope, Principal } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { describe, expect, it, type Mock, onTestFinished, vi } from 'vitest'
import { ApiSessionAgentController } from '../src/agent.ts'
import type { SessionSummary } from '../src/types.ts'
import { createSessionTestController, createSessionTestRemote, mountTestPersistence, storeSession } from './test-remote.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** Scoped non-owner for the deletion Gateway cases. */
    'delete-viewer': { readonly kind: 'delete-viewer' }
  }
}

const id = (value: string): SessionId => brandString<SessionId>(value)
const sessionId = id('selected')
const request = { sessionId }
const success = { ok: true, value: { deleted: true } }

async function openData(ctx: Context, start: AgentStartRequest): Promise<SessionData> {
  if (start.kind === 'data') return start.data
  if (start.kind === 'resume') return ctx.sessionData.open(start.sessionId, { mode: 'write' })
  return ctx.sessionData.create(buildSessionHeader(start.sessionId, start.meta))
}

async function mountWorkspace(ctx: Context): Promise<string> {
  const cwd = await realpath(dirname(await mountTestPersistence(ctx)))
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(cwd, 'domain') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(WorkspaceRegistry, {})
  return cwd
}

async function loopBench() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const cwd = await mountWorkspace(ctx)
  await ctx.plugin(AgentLoop, {})
  const create = vi.spyOn(ctx.agents, 'create')
  const remote = await createSessionTestRemote(ctx, { cwd, defaultModelSelection: () => ({ provider: 'fixture', model: 'fixture' }) })
  await expect(remote.create(request)).resolves.toMatchObject({ ok: true, value: request })
  const agent = ctx.agents.get(sessionId)!
  const handle = create.mock.settledResults[0]
  if (handle?.type !== 'fulfilled') throw new Error('Expected a live Agent')
  create.mockRestore()
  return { ctx, agent, remote, handle: handle.value }
}

function invokeDelete(ctx: Context, principal: Principal, signal = new AbortController().signal): Promise<unknown> {
  const peer: PeerScope = {
    id: brandString<PeerId>('delete-test'), ctx, principal, interactions: 'answer',
    signal: new AbortController().signal, dispose: async () => {},
  }
  return ctx.typertGateway.invoke({ peer, namespace: 'session', method: 'delete', args: { request }, signal })
}

async function bench() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  const cwd = await mountWorkspace(ctx)

  const running = new Set<SessionId>()
  const handles = new Map<SessionId, { agent: Agent; dispose: Mock<AgentHandle['dispose']> }>()
  const cancel = vi.fn()
  ctx.agents.setFactory({
    async start(ownerCtx, start) {
      const data = await openData(ctx, start)
      const close = ctx.effect(() => () => data.close())
      const session = prepareStoredSession(ctx, data, { mode: start.kind === 'resume' ? 'restore' : 'create' })
      await data.flush()
      const detach = ctx.effect(() => ctx.sessions.enter(session))
      ctx.sessions.announce(session)
      const fixture: Partial<Agent> = {
        ctx: ownerCtx, id: session.id, session, cancel, inbox: createInboxStub(),
        runMaintenance: task => task(new AbortController().signal),
        get status() { return running.has(session.id) ? 'running' as const : 'idle' as const },
      }
      const agent = fixture as Agent
      const setup = await start.setup?.(ownerCtx, agent)
      setup?.commit()
      const unregister = await registerTestAgent(ctx, agent)
      const dispose = vi.fn(async () => {
        await close()
        await unregister()
        await detach()
      })
      const handle = { agent, dispose }
      handles.set(session.id, handle)
      return handle
    },
  })
  const defaults = { cwd, defaultModelSelection: () => ({ provider: 'fixture', model: 'fixture' }) }
  const controller = await createSessionTestController(ctx, defaults)
  const remote = await createSessionTestRemote(ctx, defaults)
  const removed: SessionId[] = []
  const added: SessionSummary[] = []
  const errors: string[] = []
  const stop = vi.fn()
  ctx.on('api-session/removed', (target) => { removed.push(target) })
  ctx.on('api-session/added', (summary) => { added.push(summary) })
  ctx.on('api-session/error', (_target, message) => { errors.push(message) })
  ctx.on('workspace/session-stop', stop)
  const stored = (target = sessionId) => storeSession(ctx, buildSessionHeader(target, { cwd }))
  const created = async () => {
    await expect(remote.create(request)).resolves.toMatchObject({ ok: true, value: request })
    return handles.get(sessionId)!
  }
  return { ctx, cwd, remote, controller, stored, created, handles, running, cancel, stop, removed, added, errors }
}

describe('confirmed Session removal', () => {
  it.each(['live', 'cold'])('rejects a delayed second confirmation against a same-id %s replacement', async (kind) => {
    const b = await bench()
    const header = await b.stored()
    if (kind === 'live') await b.created()
    const summary = (await b.controller.list({}, new AbortController().signal)).items[0]!
    expect(summary.lifecycle).toBeTruthy()
    const confirmed = { sessionId, expectedLifecycle: summary.lifecycle! }
    await expect(b.remote.delete(confirmed)).resolves.toEqual(success)
    await expect(b.remote.delete(confirmed)).resolves.toEqual(success)
    // Preserve the entire header, including createdAt, to exclude timestamp-only checks.
    await storeSession(b.ctx, header)
    const replacement = kind === 'live' ? await b.created() : undefined
    await expect(b.remote.delete(confirmed)).resolves.toMatchObject({
      ok: false, error: { code: 'session/delete-unavailable', details: { reason: 'stale-handle' } },
    })
    if (replacement) expect(replacement.dispose).not.toHaveBeenCalled()
    expect((await b.ctx.sessionPersistence.stat(sessionId))?.header).toMatchObject(header)
  })

  it('keeps a delayed list bound to its own cold revision across a concurrent listing', async () => {
    const b = await bench()
    const header = await b.stored()
    const signal = new AbortController().signal
    const query = b.ctx.sessionQuery.listSessions.bind(b.ctx.sessionQuery)
    const original = await b.controller.list({}, signal)
    vi.spyOn(b.ctx.sessionQuery, 'listSessions').mockImplementationOnce(async (listing) => {
      const rows = await query(listing)
      await using removal = await b.ctx.sessionPersistence.reserveDeletion(sessionId)
      await removal.delete()
      await storeSession(b.ctx, header)
      const newer = await b.controller.list({}, signal)
      expect(newer.items[0]?.lifecycle).not.toBe(original.items[0]?.lifecycle)
      return rows
    })
    const delayed = await b.controller.list({}, signal)
    expect(delayed.items[0]?.lifecycle).toBe(original.items[0]?.lifecycle)
  })

  it('rechecks the retired owner revision under reservation before deleting a replacement', async () => {
    const b = await bench()
    const handle = await b.created()
    const expectedLifecycle = b.added.at(-1)!.lifecycle!
    const reserve = b.ctx.sessionPersistence.reserveDeletion.bind(b.ctx.sessionPersistence)
    vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion').mockImplementationOnce(async (target, options) => {
      await using old = await reserve(target)
      await old.delete()
      await storeSession(b.ctx, handle.agent.session.header)
      return await reserve(target, options)
    })
    await expect(b.remote.delete({ sessionId, expectedLifecycle })).resolves.toMatchObject({
      ok: false, error: { code: 'session/delete-unavailable', details: { reason: 'stale-handle' } },
    })
    expect(handle.dispose).toHaveBeenCalledOnce()
    expect(await b.ctx.sessionPersistence.stat(sessionId)).toBeDefined()
    expect(b.removed).toEqual([])
  })

  it('reconciles a cold Session before one removal and leaves an immediate replacement live', async () => {
    const b = await bench()
    await b.stored()
    const workspace = await b.ctx.workspaceRegistry.create(b.cwd)
    await workspace.attachSession(sessionId)
    await b.ctx.workspaceRegistry.pinSession(sessionId)
    const reserve = vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion')
    const { signal } = new AbortController()
    await expect(b.remote.delete(request, signal)).resolves.toEqual(success)
    expect(reserve).toHaveBeenCalledExactlyOnceWith(sessionId, { verified: true, signal })
    expect(b.removed).toEqual([sessionId])
    expect(workspace.sessionIds).toEqual([])
    expect(b.ctx.workspaceRegistry.pinnedSessionIds).toEqual([])
    expect(await b.ctx.sessionPersistence.stat(sessionId)).toBeUndefined()
    await b.created()
    await b.ctx.parallel('workspace/session-deleted', { sessionIds: [sessionId] })
    expect(b.removed).toEqual([sessionId])
    expect(b.added.at(-1)).toMatchObject({ sessionId, agentAvailable: true })
    expect(b.stop).not.toHaveBeenCalled()
  })

  it.each(['create', 'resume', 'reuse'])('retires the exact idle handle from %s without a disposal echo', async (method) => {
    const b = await bench()
    if (method !== 'create') await b.stored()
    if (method === 'resume') await b.controller.resolveAgent(sessionId)
    else await b.created()
    const handle = b.handles.get(sessionId)!
    b.added.length = 0
    const reserve = b.ctx.sessionPersistence.reserveDeletion.bind(b.ctx.sessionPersistence)
    vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion').mockImplementationOnce((target, options) => {
      expect(b.ctx.agents.get(target)).toBeUndefined()
      expect(b.ctx.sessions.get(target)).toBeUndefined()
      expect(b.removed).toEqual([])
      return reserve(target, options)
    })
    await expect(b.remote.delete(request)).resolves.toEqual(success)
    expect(handle.dispose).toHaveBeenCalledOnce()
    expect(b.cancel).not.toHaveBeenCalled()
    expect(b.stop).not.toHaveBeenCalled()
    expect(b.added).toEqual([])
    expect(b.removed).toEqual([sessionId])
    expect(await b.ctx.sessionPersistence.stat(sessionId)).toBeUndefined()
  })

  it.each(['side', 'subagent'] as const)('distinguishes confirmed %s removal in a partial native cascade', async (origin) => {
    const b = await bench()
    await b.stored()
    const child = id('child')
    await storeSession(b.ctx, buildSessionHeader(child, { cwd: b.cwd, parentSession: sessionId, origin }))
    const removals = vi.fn()
    b.ctx.on('api-session/removed', removals)
    const reserve = b.ctx.sessionPersistence.reserveDeletion.bind(b.ctx.sessionPersistence)
    vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion').mockImplementation(async (target, options) => {
      const held = await reserve(target, options)
      if (target === sessionId) vi.spyOn(held, 'delete').mockRejectedValueOnce(new Error('parent removal failed'))
      return held
    })
    await expect(b.ctx.workspaceRegistry.deleteSession(sessionId)).rejects.toMatchObject({ remainingSessionIds: [sessionId] })
    expect(b.removed).toEqual([child])
    expect(removals).toHaveBeenCalledExactlyOnceWith(child, 'deleted')
  })

  it('restores cold availability on storage refusal and removes the row only on a successful retry', async () => {
    const b = { ...await loopBench(), added: [] as SessionSummary[], removed: [] as SessionId[] }
    b.ctx.on('api-session/added', (summary) => { b.added.push(summary) })
    b.ctx.on('api-session/removed', (target) => { b.removed.push(target) })
    vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion').mockRejectedValueOnce(new SessionAlreadyOwnedError(sessionId))
    await expect(b.remote.delete(request)).resolves.toMatchObject({
      ok: false, error: { code: 'session/delete-unavailable', details: { sessionId, reason: 'persistence-conflict' } },
    })
    expect(b.removed).toEqual([])
    expect(b.added).toMatchObject([{ sessionId, agentAvailable: false, running: false }])
    expect(await b.ctx.sessionPersistence.stat(sessionId)).toBeDefined()
    await expect(b.remote.delete({ sessionId, expectedLifecycle: b.added[0]!.lifecycle! })).resolves.toEqual(success)
    expect(b.removed).toEqual([sessionId])
  })

  it('releases its exact disposal mark on failure and keeps unrelated disposals observable', async () => {
    const b = await bench()
    const handle = await b.created()
    const other = await b.ctx.agents.create({ sessionId: id('other'), meta: { cwd: b.cwd } })
    vi.mocked(handle.dispose).mockImplementationOnce(async () => {
      await other.dispose()
      throw new Error('dispose failed at private/path')
    })
    const reserve = vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion')
    await expect(b.remote.delete(request)).resolves.toMatchObject({ ok: false, error: { code: 'gateway/internal' } })
    expect(b.removed).toEqual([other.agent.id])
    expect(b.errors.join(' ')).not.toContain('private/path')
    expect(reserve).not.toHaveBeenCalled()
    await handle.dispose()
    expect(b.removed).toEqual([other.agent.id, sessionId])
  })
})

describe('Session deletion refusals', () => {
  it.each(['next-turn', 'next-step'] as const)('protects durable %s input after cancel and cold restart without waking the Agent', async (target) => {
    const { ctx, agent, remote, handle } = await loopBench()
    const message = createUserMessage({ content: [{ type: 'text', text: 'unsent' }], source: { kind: 'user' } })
    agent.inbox.append(target, message)
    await expect(remote.cancel(request)).resolves.toMatchObject({ ok: true, value: { accepted: true } })
    await ctx.sessions.flush(agent.session)
    const location = (await ctx.sessionPersistence.stat(sessionId))?.location
    if (location?.kind !== 'jsonl') throw new Error('Expected a JSONL fixture')
    const preserved = await readFile(location.path)
    await handle.dispose()
    // Normal teardown clears a ready loop's queue. Restore the bytes a process exit after cancel would leave.
    await writeFile(location.path, preserved)
    const wake = vi.spyOn(ctx.agents, 'resume')
    await expect(remote.delete(request)).resolves.toMatchObject({
      ok: false, error: { code: 'session/agent-busy', details: { reason: 'pending-input' } },
    })
    expect(wake).not.toHaveBeenCalled()
    expect(ctx.agents.get(sessionId)).toBeUndefined()
    expect(await readFile(location.path)).toEqual(preserved)
  })

  it('refuses a changed cold revision between projection and reservation', async () => {
    const b = await bench()
    await b.stored()
    const reserve = b.ctx.sessionPersistence.reserveDeletion.bind(b.ctx.sessionPersistence)
    vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion').mockImplementationOnce(async (target, options) => {
      await using old = await reserve(target)
      await old.delete()
      await b.stored()
      return await reserve(target, options)
    })
    await expect(b.remote.delete(request)).resolves.toMatchObject({
      ok: false, error: { code: 'session/agent-busy', details: { reason: 'pending-input' } },
    })
    expect(await b.ctx.sessionPersistence.stat(sessionId)).toBeDefined()
  })

  it('fails closed on nonempty history without a registered inbox projection', async () => {
    const b = await bench()
    const handle = await b.created()
    handle.agent.session.append('turn/start', { turn: 1 })
    await handle.dispose()
    await expect(b.remote.delete(request)).resolves.toMatchObject({
      ok: false, error: { code: 'session/agent-busy', details: { reason: 'pending-input' } },
    })
    expect(await b.ctx.sessionPersistence.stat(sessionId)).toBeDefined()
  })

  it.each(['stat', 'commit'])('protects a cold inbox when reservation verification fails at %s', async (stage) => {
    const b = await bench()
    await b.stored()
    const persistence = b.ctx.sessionPersistence
    const location = (await persistence.stat(sessionId))?.location
    if (location?.kind !== 'jsonl') throw new Error('Expected a JSONL fixture')
    if (stage === 'stat') {
      const reserve = persistence.reserveDeletion.bind(persistence)
      vi.spyOn(persistence, 'reserveDeletion').mockImplementationOnce(async (target, options) => {
        const held = await reserve(target, options)
        vi.spyOn(persistence, 'stat').mockRejectedValueOnce(new Error('read failed'))
        return held
      })
    } else {
      b.ctx.on('workspace/session-activity', async (_request, next) => {
        await appendFile(location.path, '\n')
        return next()
      })
    }
    await expect(b.remote.delete(request)).resolves.toMatchObject({
      ok: false, error: { code: 'session/agent-busy', details: { reason: 'pending-input' } },
    })
    expect(await persistence.stat(sessionId)).toBeDefined()
    expect(b.removed).toEqual([])
  })

  it.each(['next-turn', 'next-step'] as const)('keeps accepted %s input live and durable on refusal', async (target) => {
    const { ctx, agent, remote } = await loopBench()
    const message = createUserMessage({ content: [{ type: 'text', text: 'pending' }], source: { kind: 'user' } })
    agent.inbox.append(target, message)
    await ctx.sessionPersistence.flush()
    const reader = await ctx.sessionPersistence.open(sessionId, 'read')
    const reserve = vi.spyOn(ctx.sessionPersistence, 'reserveDeletion')
    try {
      await expect(remote.delete(request)).resolves.toMatchObject({
        ok: false, error: { code: 'session/agent-busy', details: { reason: 'pending-input' } },
      })
      expect(ctx.agents.get(sessionId)).toBe(agent)
      expect(target === 'next-turn' ? agent.inbox.nextTurn : agent.inbox.nextStep).toEqual([message])
      expect(reserve).not.toHaveBeenCalled()
    } finally {
      await reader.close()
    }
    await ctx.sessionPersistence.flush()
    const reopened = await ctx.sessionPersistence.open(sessionId, 'read')
    try {
      const { events } = await reopened.read()
      expect(events.filter(event => event.type === 'agent/inbox/spliced')).toMatchObject([
        { data: { target, inserted: [{ id: message.id }] } },
      ])
    } finally {
      await reopened.close()
    }
  })

  it('refuses a prompt queued during preflight before disposing the owner', async () => {
    const b = await bench()
    const handle = await b.created()
    const message = createUserMessage({ content: [{ type: 'text', text: 'new input' }], source: { kind: 'user' } })
    b.ctx.on('workspace/session-activity', async (_request, next) => {
      handle.agent.inbox.append('next-turn', message)
      return next()
    })
    await expect(b.remote.delete(request)).resolves.toMatchObject({ error: { details: { reason: 'pending-input' } } })
    expect(handle.agent.inbox.nextTurn).toEqual([message])
    expect(handle.dispose).not.toHaveBeenCalled()
  })

  it('refuses active maintenance synchronously at admission and can retire the idle loop afterwards', async () => {
    const { ctx, agent, remote } = await loopBench()
    const list = vi.spyOn(ctx.sessionPersistence, 'list')
    const reserve = vi.spyOn(ctx.sessionPersistence, 'reserveDeletion')
    const release = Promise.withResolvers<undefined>()
    const maintenance = agent.runMaintenance(async (signal) => {
      await release.promise
      signal.throwIfAborted()
    })
    try {
      expect(agent.status).toBe('idle')
      await expect(remote.delete(request)).resolves.toMatchObject({
        ok: false, error: { code: 'session/delete-unavailable', details: { reason: 'running' } },
      })
      expect(ctx.agents.get(sessionId)).toBe(agent)
      expect(list).not.toHaveBeenCalled()
      expect(reserve).not.toHaveBeenCalled()
    } finally {
      release.resolve(undefined)
      await maintenance
    }
    await expect(remote.delete(request)).resolves.toEqual(success)
    expect(ctx.agents.get(sessionId)).toBeUndefined()
  })

  it('refuses a linked hot generation before disposing the owner', async (context) => {
    const b = await bench()
    const handle = await b.created()
    handle.agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'persist me' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    await b.ctx.sessions.flush(handle.agent.session)
    const location = (await b.ctx.sessionPersistence.stat(sessionId))?.location
    if (location?.kind !== 'jsonl') throw new Error('Expected a JSONL fixture')
    const outside = join(b.cwd, 'linked.jsonl')
    await rename(location.path, outside)
    const bytes = await readFile(outside)
    try {
      await symlink(outside, location.path, 'file')
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return context.skip()
      throw error
    }
    await expect(b.remote.delete(request)).resolves.toMatchObject({
      ok: false, error: { code: 'session/delete-unavailable', details: { storageCode: 'SESSION_DELETE_UNSAFE' } },
    })
    expect(handle.dispose).not.toHaveBeenCalled()
    expect(await readFile(outside)).toEqual(bytes)
    expect(b.removed).toEqual([])
  })

  it('checks both capabilities before touching a live owner', async () => {
    const b = await bench()
    const handle = await b.created()
    const capabilities = vi.spyOn(b.ctx.sessionPersistence, 'capabilities')
    for (const support of [{ delete: false, verifiedDelete: true }, { delete: true }]) {
      capabilities.mockReturnValue(support)
      await expect(b.remote.delete(request)).resolves.toMatchObject({
        ok: false, error: { code: 'session/delete-unsupported', details: request },
      })
    }
    expect(handle.dispose).not.toHaveBeenCalled()
    expect(b.removed).toEqual([])
  })

  it('refuses work already running or started during preflight without cancellation', async () => {
    const b = await bench()
    const handle = await b.created()
    const list = b.ctx.sessionPersistence.listDeletionHeaders!.bind(b.ctx.sessionPersistence)
    const check = vi.spyOn(b.ctx.sessionPersistence, 'listDeletionHeaders').mockImplementationOnce(async (options) => {
      const headers = await list(options)
      b.running.add(sessionId)
      return headers
    })
    const refusal = { ok: false, error: { code: 'session/delete-unavailable', details: { reason: 'running' } } }
    b.running.add(sessionId)
    await expect(b.remote.delete(request)).resolves.toMatchObject(refusal)
    expect(check).not.toHaveBeenCalled()
    b.running.clear()
    await expect(b.remote.delete(request)).resolves.toMatchObject(refusal)
    expect(handle.dispose).not.toHaveBeenCalled()
    expect(b.cancel).not.toHaveBeenCalled()
    expect(b.stop).not.toHaveBeenCalled()
  })

  it('leaves foreign Agents and a different live instance under a retained id alone', async () => {
    const b = await bench()
    const foreign = await b.ctx.agents.create({ sessionId, meta: { cwd: b.cwd } })
    await expect(b.remote.delete(request)).resolves.toMatchObject({
      ok: false, error: { code: 'session/delete-unavailable', details: { reason: 'foreign-agent' } },
    })
    expect(b.handles.get(foreign.agent.id)?.dispose).not.toHaveBeenCalled()
    await foreign.dispose()
    const handle = await b.created()
    const replacement: Partial<Agent> = { id: sessionId, session: handle.agent.session, ctx: b.ctx, status: 'idle' }
    const lookup = vi.spyOn(b.ctx.agents, 'get').mockReturnValue(replacement as Agent)
    await expect(b.remote.delete(request)).resolves.toMatchObject({
      ok: false, error: { code: 'session/delete-unavailable', details: { reason: 'stale-handle' } },
    })
    lookup.mockRestore()
    expect(handle.dispose).not.toHaveBeenCalled()
  })

  it.each([undefined, 'missing', 'parent'])('protects cold and live subagents with parent %s', async (parent) => {
    const b = await bench()
    await b.stored(id('parent'))
    await storeSession(b.ctx, buildSessionHeader(sessionId, {
      cwd: b.cwd, origin: 'subagent', ...(parent === undefined ? {} : { parentSession: id(parent) }),
    }))
    const refusal = { ok: false, error: { code: 'session/delete-unavailable', details: { reason: 'subagent-owned' } } }
    await expect(b.remote.delete(request)).resolves.toMatchObject(refusal)
    const live = await b.ctx.agents.resume({ resumeSessionId: sessionId })
    await expect(b.remote.delete(request)).resolves.toMatchObject(refusal)
    b.running.add(sessionId)
    await expect(b.remote.delete(request)).resolves.toMatchObject(refusal)
    expect(b.handles.get(live.agent.id)?.dispose).not.toHaveBeenCalled()
    expect(b.removed).toEqual([])
    expect(b.stop).not.toHaveBeenCalled()
  })

  it.each(['side', 'subagent'] as const)('leaves an idle parent and its %s child untouched', async (origin) => {
    const b = await bench()
    const handle = await b.created()
    const child = id('child')
    await storeSession(b.ctx, buildSessionHeader(child, { cwd: b.cwd, parentSession: sessionId, origin }))
    await expect(b.remote.delete(request)).resolves.toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    expect(handle.dispose).not.toHaveBeenCalled()
    expect(await b.ctx.sessionPersistence.stat(child)).toBeDefined()
    expect(b.removed).toEqual([])
    expect(b.stop).not.toHaveBeenCalled()
  })

  it.each(['read', 'write'] as const)('reports an open JSONL %s handle as contention', async (access) => {
    const b = await bench()
    await b.stored()
    const handle = await b.ctx.sessionPersistence.open(sessionId, access)
    try {
      await expect(b.remote.delete(request)).resolves.toMatchObject({
        ok: false, error: { code: 'session/delete-unavailable', details: { sessionId, reason: 'persistence-conflict' } },
      })
      expect(b.removed).toEqual([])
    } finally {
      await handle.close()
    }
    await expect(b.remote.delete(request)).resolves.toEqual(success)
  })

  it.each(['SESSION_DELETE_UNSAFE', 'SESSION_DELETE_UNIDENTIFIED', 'SESSION_DELETE_RESIDUE', 'SESSION_DELETE_CHANGED', 'SESSION_DELETE_LOADING', 'SESSION_DELETE_UNAVAILABLE'])(
    'preserves the row and redacts Host paths for %s', async (code) => {
      const b = await bench()
      await b.stored()
      const refusal = new HarnessError('private/path', code)
      vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion').mockRejectedValueOnce(new Error('reserve failed', { cause: refusal }))
      const reply = await b.remote.delete(request)
      expect(reply).toMatchObject({
        ok: false, error: { code: 'session/delete-unavailable', details: { sessionId, reason: 'persistence-conflict' } },
      })
      if (code !== 'SESSION_DELETE_LOADING') expect(reply).toMatchObject({ error: { details: { storageCode: code } } })
      expect(JSON.stringify(reply)).not.toContain('private/path')
      expect(b.errors.join(' ')).not.toContain('private/path')
      expect(b.removed).toEqual([])
    },
  )

  it('retains a storage refusal grouped with a failed release', async () => {
    const b = await bench()
    const failure = new HarnessError('private/path', 'SESSION_DELETE_CHANGED')
    vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion').mockRejectedValueOnce(new AggregateError([failure, new Error('release')]))
    await expect(b.remote.delete(request)).resolves.toMatchObject({
      ok: false, error: { code: 'session/delete-unavailable', details: { storageCode: 'SESSION_DELETE_CHANGED' } },
    })
  })

  it('cancels before removal through the Gateway without changing the history', async () => {
    const b = await bench()
    await b.stored()
    await b.ctx.plugin(TypertGatewayService)
    await expect(invokeDelete(b.ctx, { kind: 'owner' }, AbortSignal.abort())).rejects.toMatchObject({ code: 'gateway/cancelled' })
    expect(await b.ctx.sessionPersistence.stat(sessionId)).toBeDefined()
    expect(b.removed).toEqual([])
  })

  it.each(['cleanup', 'registry', 'success'])('preserves the %s outcome through a late Gateway abort', async (outcome) => {
    const b = await bench()
    await b.ctx.plugin(TypertGatewayService)
    await b.created()
    b.added.length = 0
    const controller = new AbortController()
    const persistence = b.ctx.sessionPersistence
    const reserve = persistence.reserveDeletion.bind(persistence)
    vi.spyOn(persistence, 'reserveDeletion').mockImplementationOnce(async (target, options) => {
      const held = await reserve(target, options)
      const remove = held.delete.bind(held)
      vi.spyOn(held, 'delete').mockImplementationOnce(async () => {
        await remove()
        controller.abort()
        if (outcome === 'cleanup') throw new HarnessError('private/path', 'SESSION_DELETE_INCOMPLETE')
        if (outcome === 'registry') vi.spyOn(persistence, 'stat').mockRejectedValueOnce(new Error('private/path'))
      })
      return held
    })
    const reply = await invokeDelete(b.ctx, { kind: 'owner' }, controller.signal)
    if (outcome === 'success') {
      expect(reply).toEqual({ deleted: true })
      expect(b.removed).toEqual([sessionId])
    } else {
      expect(reply).toMatchObject({ deleted: false, code: 'gateway/internal', message: expect.stringContaining('incomplete') as unknown })
      expect(JSON.stringify(reply)).not.toContain('private/path')
      expect(b.errors).toEqual([expect.stringContaining('incomplete')])
      expect(b.removed).toEqual([])
    }
    expect(await persistence.stat(sessionId)).toBeUndefined()
    expect(b.added).toEqual([])
  })
})

describe('Session deletion admission', () => {
  it('rejects another delete, create, fork and resume until the first reservation settles', async () => {
    const b = await bench()
    await b.stored()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const reserve = b.ctx.sessionPersistence.reserveDeletion.bind(b.ctx.sessionPersistence)
    vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion').mockImplementationOnce(async (target, options) => {
      const held = await reserve(target, options)
      entered.resolve(undefined)
      await release.promise
      return held
    })
    const winner = b.remote.delete(request)
    try {
      await entered.promise
      await expect(b.remote.delete(request)).resolves.toMatchObject({
        ok: false, error: { code: 'session/delete-unavailable', details: { sessionId, reason: 'deleting' } },
      })
      const busy = { error: { code: 'session/agent-busy' } }
      await expect(b.remote.create(request)).resolves.toMatchObject(busy)
      await expect(b.remote.fork(request)).resolves.toMatchObject(busy)
      await expect(b.controller.resolveAgent(sessionId)).resolves.toMatchObject(busy)
      expect(b.removed).toEqual([])
    } finally {
      release.resolve(undefined)
    }
    await expect(winner).resolves.toEqual(success)
    expect(b.removed).toEqual([sessionId])
  })

  it('keeps a rename racing the deletion fence classified as busy', async () => {
    const b = await bench()
    await b.ctx.plugin(SessionTitleService, { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 40 })
    await b.created()
    const rename = b.controller.rename({ sessionId, title: 'pending title' })
    const deleting = b.controller.delete(request, new AbortController().signal)
    await expect(rename).rejects.toMatchObject({ code: 'session/agent-busy', details: { reason: 'deleting' } })
    await expect(deleting).resolves.toEqual({ deleted: true })
  })

  it('blocks promotion from an observation obtained before the fence', async () => {
    const b = await bench()
    await b.stored()
    const agents = new ApiSessionAgentController(b.ctx)
    using observed = await b.ctx.sessionQuery.observeSession(sessionId)
    using deletion = agents.beginDeletion(sessionId)
    await deletion.settle(new AbortController().signal)
    await expect(agents.resolveObservedAgent(observed)).resolves.toMatchObject({ error: { code: 'session/agent-busy' } })
    expect(b.handles.size).toBe(0)
  })

  it.each(['resume', 'create'])('waits for both activation paths when %s rejects first', async (first) => {
    const b = await bench()
    const entered = Promise.withResolvers<undefined>()
    const rejectFirst = Promise.withResolvers<undefined>()
    const releaseLast = Promise.withResolvers<undefined>()
    const observe = b.ctx.sessionQuery.observeSession.bind(b.ctx.sessionQuery)
    const gate = async (path: string) => {
      if (path === 'create') entered.resolve(undefined)
      if (path === first) {
        await rejectFirst.promise
        throw new Error('activation failed')
      }
      await releaseLast.promise
      return observe(sessionId)
    }
    vi.spyOn(b.ctx.sessionQuery, 'observeSession')
      .mockImplementationOnce(() => gate('resume'))
      .mockImplementationOnce(() => gate('create'))
    const reserve = vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion')
    const resume = b.controller.resolveAgent(sessionId)
    const create = b.remote.create(request)
    await entered.promise
    const deleting = b.controller.delete(request, new AbortController().signal)
    try {
      rejectFirst.resolve(undefined)
      if (first === 'resume') await resume
      else await create
      await expect(b.remote.delete(request)).resolves.toMatchObject({ error: { details: { reason: 'deleting' } } })
      expect(reserve).not.toHaveBeenCalled()
    } finally {
      releaseLast.resolve(undefined)
    }
    await Promise.all([resume, create])
    await expect(deleting).resolves.toEqual({ deleted: true })
    expect(b.ctx.agents.get(sessionId)).toBeUndefined()
    expect(b.removed).toEqual([sessionId])
  })

  it.each(['named', 'minted'])('waits through %s creation and Workspace attachment', async (kind) => {
    const b = await bench()
    const workspace = await b.ctx.workspaceRegistry.create(b.cwd)
    const attached = Promise.withResolvers<SessionId>()
    const release = Promise.withResolvers<undefined>()
    const attach = workspace.attachSession.bind(workspace)
    vi.spyOn(workspace, 'attachSession').mockImplementationOnce(async (target) => {
      attached.resolve(target)
      await release.promise
      await attach(target)
    })
    const create = b.remote.create({ workspaceId: workspace.id, ...(kind === 'named' ? request : {}) })
    const target = await attached.promise
    const controller = new AbortController()
    const cancelled = b.controller.delete({ sessionId: target }, controller.signal)
    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ code: 'gateway/cancelled' })
    // The next request must own the fence but still wait on the original attachment.
    const deleting = b.controller.delete({ sessionId: target }, new AbortController().signal)
    try {
      await expect(b.controller.resolveAgent(target)).resolves.toMatchObject({ error: { code: 'session/agent-busy' } })
      expect(b.handles.get(target)?.dispose).not.toHaveBeenCalled()
    } finally {
      release.resolve(undefined)
    }
    await expect(create).resolves.toMatchObject({ ok: true, value: { sessionId: target } })
    await expect(deleting).resolves.toEqual({ deleted: true })
    expect(workspace.sessionIds).not.toContain(target)
    expect(b.removed).toEqual([target])
  })

  it('drains a fork before checking for a new side conversation and keeps both histories', async () => {
    const b = await bench()
    const parent = await b.created()
    parent.agent.session.append('turn/start', { turn: 1 })
    parent.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const planning = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const fork = b.controller.forkSession(sessionId, async () => {
      planning.resolve(undefined)
      await release.promise
      return { cut: { kind: 'latest-completed-turn' }, meta: { origin: 'side', parentSession: sessionId } }
    })
    await Promise.race([planning.promise, fork])
    const deleting = b.remote.delete(request)
    try {
      await expect(b.remote.fork(request)).resolves.toMatchObject({ error: { code: 'session/agent-busy' } })
      expect(parent.dispose).not.toHaveBeenCalled()
    } finally {
      release.resolve(undefined)
    }
    const child = await fork
    await expect(deleting).resolves.toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    expect(b.ctx.sessions.get(child.sessionId)?.header.parentSession).toBe(sessionId)
    expect(parent.dispose).not.toHaveBeenCalled()
    expect(b.removed).toEqual([])
    expect(b.stop).not.toHaveBeenCalled()
  })

  it('denies a scoped viewer at the Gateway and enforces owner identity even with a mistaken grant', async () => {
    const b = await bench()
    const { ctx } = b
    await b.stored()
    await ctx.plugin(TypertGatewayService)
    const actions: Array<'session/prompt' | 'session/delete'> = ['session/prompt']
    ctx.remoteAccess.registerPolicy('delete-viewer', {
      bindings: () => [{
        role: { name: 'delete-test', resource: 'session', actions },
        resource: { kind: 'session', id: sessionId },
      }],
    })
    const invoke = (principal: Principal) => invokeDelete(ctx, principal)
    const viewer: Principal = { kind: 'delete-viewer' }
    await expect(invoke(viewer)).rejects.toMatchObject({ code: 'remote-access/denied', details: { reason: 'no-allow' } })
    actions.push('session/delete')
    await expect(invoke(viewer)).rejects.toMatchObject({ code: 'remote-access/denied', details: { reason: 'owner-only' } })
    expect(b.removed).toEqual([])
    await expect(invoke({ kind: 'owner' })).resolves.toEqual({ deleted: true })
    expect(b.removed).toEqual([sessionId])
  })
})
