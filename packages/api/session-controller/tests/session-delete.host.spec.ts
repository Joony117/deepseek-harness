/** Owner-only Session deletion through Typert, the live registries and disposable JSONL stores. */

import { realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type AgentHandle, type AgentStartRequest } from '@deepseek-ai/dsh-agent'
import { prepareStoredSession, registerTestAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import type { PeerId, PeerScope, Principal } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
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

async function bench() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  const cwd = await realpath(dirname(await mountTestPersistence(ctx)))
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(cwd, 'domain') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(WorkspaceRegistry, {})

  const running = new Set<SessionId>()
  const handles = new Map<SessionId, AgentHandle>()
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
        ctx: ownerCtx, id: session.id, session, cancel,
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
  ctx.on('api-session/removed', target => { removed.push(target) })
  ctx.on('api-session/added', summary => { added.push(summary) })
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

  it('relays only confirmed ids on a partial native cascade', async () => {
    const b = await bench()
    await b.stored()
    const child = id('child')
    await storeSession(b.ctx, buildSessionHeader(child, { cwd: b.cwd, parentSession: sessionId, origin: 'side' }))
    const reserve = b.ctx.sessionPersistence.reserveDeletion.bind(b.ctx.sessionPersistence)
    vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion').mockImplementation(async (target, options) => {
      const held = await reserve(target, options)
      if (target === sessionId) vi.spyOn(held, 'delete').mockRejectedValueOnce(new Error('parent removal failed'))
      return held
    })
    await expect(b.ctx.workspaceRegistry.deleteSession(sessionId)).rejects.toMatchObject({ remainingSessionIds: [sessionId] })
    expect(b.removed).toEqual([child])
  })

  it('restores cold availability on storage refusal and removes the row only on a successful retry', async () => {
    const b = await bench()
    await b.stored()
    await b.created()
    b.added.length = 0
    vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion').mockRejectedValueOnce(new SessionAlreadyOwnedError(sessionId))
    await expect(b.remote.delete(request)).resolves.toMatchObject({
      ok: false, error: { code: 'session/delete-unavailable', details: { sessionId, reason: 'persistence-conflict' } },
    })
    expect(b.removed).toEqual([])
    expect(b.added).toMatchObject([{ sessionId, agentAvailable: false, running: false }])
    expect(await b.ctx.sessionPersistence.stat(sessionId)).toBeDefined()
    await expect(b.remote.delete(request)).resolves.toEqual(success)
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
    const list = b.ctx.sessionPersistence.list.bind(b.ctx.sessionPersistence)
    const check = vi.spyOn(b.ctx.sessionPersistence, 'list').mockImplementationOnce(async options => {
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
    expect(foreign.dispose).not.toHaveBeenCalled()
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
    expect(live.dispose).not.toHaveBeenCalled()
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

  it.each(['SESSION_DELETE_UNSAFE', 'SESSION_DELETE_UNIDENTIFIED', 'SESSION_DELETE_RESIDUE', 'SESSION_DELETE_CHANGED', 'SESSION_DELETE_LOADING'])(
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

  it('honors early cancellation but reports incomplete cleanup despite a late abort', async () => {
    const b = await bench()
    await b.stored()
    await expect(b.remote.delete(request, AbortSignal.abort())).resolves.toMatchObject({
      ok: false, error: { code: 'gateway/cancelled' },
    })
    await b.created()
    b.added.length = 0
    const controller = new AbortController()
    const reserve = b.ctx.sessionPersistence.reserveDeletion.bind(b.ctx.sessionPersistence)
    vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion').mockImplementationOnce(async (target, options) => {
      const held = await reserve(target, options)
      const remove = held.delete.bind(held)
      vi.spyOn(held, 'delete').mockImplementationOnce(async () => {
        await remove()
        controller.abort()
        throw new HarnessError('private/path', 'SESSION_DELETE_INCOMPLETE')
      })
      return held
    })
    await expect(b.remote.delete(request, controller.signal)).resolves.toMatchObject({
      ok: false, error: { code: 'gateway/internal', message: expect.stringContaining('incomplete') },
    })
    expect(await b.ctx.sessionPersistence.stat(sessionId)).toBeUndefined()
    expect(b.removed).toEqual([])
    expect(b.added).toEqual([])
  })
})

describe('Session deletion admission', () => {
  it('rejects another delete, create, fork and resume until the first reservation settles', async () => {
    const b = await bench()
    await b.stored()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const reserve = b.ctx.sessionPersistence.reserveDeletion.bind(b.ctx.sessionPersistence)
    vi.spyOn(b.ctx.sessionPersistence, 'reserveDeletion').mockImplementationOnce(async (target, options) => {
      const held = await reserve(target, options)
      entered.resolve()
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
      release.resolve()
    }
    await expect(winner).resolves.toEqual(success)
    expect(b.removed).toEqual([sessionId])
  })

  it('blocks promotion from an observation obtained before the fence', async () => {
    const b = await bench()
    await b.stored()
    const agents = new ApiSessionAgentController(b.ctx)
    using observed = await b.ctx.sessionQuery.observeSession(sessionId)
    using deletion = agents.beginDeletion(sessionId)
    await deletion.settle()
    await expect(agents.resolveObservedAgent(observed)).resolves.toMatchObject({ error: { code: 'session/agent-busy' } })
    expect(b.handles.size).toBe(0)
  })

  it.each(['resume', 'create'])('waits for both activation paths when %s rejects first', async (first) => {
    const b = await bench()
    const entered = Promise.withResolvers<void>()
    const rejectFirst = Promise.withResolvers<void>()
    const releaseLast = Promise.withResolvers<void>()
    const observe = b.ctx.sessionQuery.observeSession.bind(b.ctx.sessionQuery)
    const gate = async (path: string) => {
      if (path === 'create') entered.resolve()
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
      rejectFirst.resolve()
      if (first === 'resume') await resume
      else await create
      await expect(b.remote.delete(request)).resolves.toMatchObject({ error: { details: { reason: 'deleting' } } })
      expect(reserve).not.toHaveBeenCalled()
    } finally {
      releaseLast.resolve()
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
    const release = Promise.withResolvers<void>()
    const attach = workspace.attachSession.bind(workspace)
    vi.spyOn(workspace, 'attachSession').mockImplementationOnce(async target => {
      attached.resolve(target)
      await release.promise
      await attach(target)
    })
    const create = b.remote.create({ workspaceId: workspace.id, ...(kind === 'named' ? request : {}) })
    const target = await attached.promise
    const deleting = b.controller.delete({ sessionId: target }, new AbortController().signal)
    try {
      await expect(b.controller.resolveAgent(target)).resolves.toMatchObject({ error: { code: 'session/agent-busy' } })
      expect(b.handles.get(target)?.dispose).not.toHaveBeenCalled()
    } finally {
      release.resolve()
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
    const planning = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const fork = b.controller.forkSession(sessionId, async () => {
      planning.resolve()
      await release.promise
      return { cut: { kind: 'latest-completed-turn' }, meta: { origin: 'side', parentSession: sessionId } }
    })
    await Promise.race([planning.promise, fork])
    const deleting = b.remote.delete(request)
    try {
      await expect(b.remote.fork(request)).resolves.toMatchObject({ error: { code: 'session/agent-busy' } })
      expect(parent.dispose).not.toHaveBeenCalled()
    } finally {
      release.resolve()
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
    const invoke = (principal: Principal) => {
      const peer: PeerScope = {
        id: brandString<PeerId>('delete-test'), ctx, principal, interactions: 'answer',
        signal: new AbortController().signal, dispose: async () => {},
      }
      return ctx.typertGateway.invoke({ peer, namespace: 'session', method: 'delete', args: { request } })
    }
    const viewer: Principal = { kind: 'delete-viewer' }
    await expect(invoke(viewer)).rejects.toMatchObject({ code: 'remote-access/denied', details: { reason: 'no-allow' } })
    actions.push('session/delete')
    await expect(invoke(viewer)).rejects.toMatchObject({ code: 'remote-access/denied', details: { reason: 'owner-only' } })
    expect(b.removed).toEqual([])
    await expect(invoke({ kind: 'owner' })).resolves.toEqual({ deleted: true })
    expect(b.removed).toEqual([sessionId])
  })
})
