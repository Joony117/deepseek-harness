/** Agent activation, composition, and initial model route owned by API Session. */

import type {} from '@deepseek-ai/dsh-fs'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, AgentOptions, AgentSetup } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import { z } from 'zod'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import type { SessionDeleteRefusal, SessionLifecycle, SessionSummary } from './types.ts'
import { coldLifecycle } from './list.ts'

/** LIFO disposal scope tracking publication guards without requiring global `DisposableStack`. */
export class PublicationScope implements Disposable {
  private readonly disposables: Disposable[] = []

  /**
   * Register a disposable guard to release when this scope exits.
   * @param disposable - Guard to dispose on scope exit.
   * @returns The registered guard.
   */
  use<T extends Disposable>(disposable: T): T {
    this.disposables.push(disposable)
    return disposable
  }

  /** Dispose all registered guards in reverse registration order. */
  [Symbol.dispose](): void {
    let firstError: unknown
    let hasError = false
    while (this.disposables.length > 0) {
      try {
        this.disposables.pop()?.[Symbol.dispose]()
      } catch (error) {
        if (!hasError) {
          firstError = error
          hasError = true
        }
      }
    }
    if (hasError) throw firstError
  }
}

/** Cold Session identity absent from persistence. */
export class ApiSessionNotFound extends Error {}

/** Session identity whose lifecycle belongs to subagent routing. */
export class ApiSessionSubagentOwnership extends Error {
  /** @param sessionId - identity reserved to subagent routing. */
  constructor(readonly sessionId: SessionId) {
    super(`session "${sessionId}" is a subagent session; use subagent delivery`)
  }
}

/** Explicit-id creation attempted to adopt a Session under another cwd. */
export class ApiSessionCwdConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedCwd: string,
    readonly existingCwd: string | undefined,
  ) {
    super(
      existingCwd === undefined
        ? `session "${sessionId}" records no cwd and cannot be adopted for "${requestedCwd}"`
        : `session "${sessionId}" belongs to "${existingCwd}", not "${requestedCwd}"`,
    )
  }
}

/** Reuse of a Session named an Agent preset while the deployment composes no preset roster. */
export class ApiSessionPresetConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedPreset: string,
  ) {
    super(`the deployment composes no agent preset roster, so session "${sessionId}" cannot run preset "${requestedPreset}"`)
  }
}

/** A blank Session chosen for reuse started a turn before this Host acquired its writer. */
class ApiSessionStartedSinceObserved extends Error {}

/** Placement and Agent preset for one Session created for a new conversation. */
export interface ApiSessionCreateRequest {
  /** Blank Session to reuse, or the identity of a new Session when none is stored under it. */
  readonly sessionId?: SessionId
  /** Directory the Session owns. */
  readonly cwd: string
  /** Preset the Session runs; the configured default when omitted. */
  readonly agentPreset?: string
  /**
   * Placement rule the caller owns, such as Workspace membership and archive state.
   * @param sessionId - existing Session named by the request.
   * @returns whether that Session may be reused.
   */
  readonly reusable: (sessionId: SessionId) => boolean
}

/** The Session one creation request created or reused. */
export interface ApiSessionCreated {
  /** Live Agent of the Session. */
  readonly agent: Agent
  /** Preset the Session ran when the request finished, before a later request for the same identity; absent without a roster. */
  readonly agentPreset: string | undefined
}

/** Resolved preset and pre-publication Agent setup for one create or resume. */
interface ApiSessionComposition {
  readonly agentPreset?: string
  readonly setup: AgentSetup
}

/** Failures produced while resolving one ordinary Session identity to its live Agent. */
export type ApiSessionAgentError = RemoteError<'session/not-found' | 'session/agent-busy' | 'session/writer-held' | 'gateway/internal'>

/** Result of resolving one ordinary Session identity to its live Agent. */
export type ApiSessionAgentResult =
  | { readonly agent: Agent }
  | { readonly error: ApiSessionAgentError }

/**
 * Test whether generic Session routing must leave an identity to subagent routing.
 * @param session - Attached or live Session whose origin is tested.
 * @returns whether subagent routing owns the Session identity.
 */
export function hasApiSessionSubagentOwner(session: Pick<Session, 'header'>): boolean {
  return session.header.origin === 'subagent'
}

/**
 * Build the stable caller-facing subagent ownership rejection.
 * @param sessionId - Session identity owned by subagent routing.
 * @returns a stable Session-domain failure.
 */
export function apiSessionSubagentOwnershipError(sessionId: SessionId): ApiSessionAgentError {
  return new RemoteError(
    'session/agent-busy',
    `session "${sessionId}" is owned by subagent routing`,
    { reason: 'use subagent delivery for this child session' },
  )
}

/** Per-identity admission fence and the exact lifecycle whose removal it owns. */
interface Deletion extends Disposable {
  /** Wait for earlier work and Workspace attachment without cancelling their publication. */
  settle(signal: AbortSignal): Promise<void>
  retiring?: Session
  cold?: SessionSummary
}

const refusalMessages: Record<SessionDeleteRefusal, string> = {
  'running': 'Stop the active work before deleting this Session.',
  'subagent-owned': 'Subagent routing owns this Session.',
  'foreign-agent': 'Another service owns this Session.',
  'stale-handle': 'The Session owner changed. Refresh the Session list.',
  'persistence-conflict': 'Session storage is busy. Wait for the current operation to finish.',
  'deleting': 'This Session is already being deleted.',
}

/**
 * Build a deletion refusal with a stable reason for the caller.
 * @param sessionId - Session selected by the owner.
 * @param reason - condition preventing deletion.
 * @returns the typed Remote failure.
 */
export function deleteUnavailable(sessionId: SessionId, reason: SessionDeleteRefusal): RemoteError<'session/delete-unavailable'> {
  return new RemoteError('session/delete-unavailable', refusalMessages[reason], { sessionId, reason })
}

/**
 * Refuse deletion when an inbox cannot be confirmed empty.
 * @returns the same pending-input diagnostic for live and detached Sessions.
 */
export function pendingInput(): RemoteError<'session/agent-busy'> {
  return new RemoteError('session/agent-busy', 'Send or clear pending input before deleting this Session.', {
    reason: 'pending-input',
  })
}

// The public wire view omits claims that can return to the inbox on resume.
const emptyInbox = z.strictObject({
  queues: z.strictObject({ 'next-turn': z.tuple([]), 'next-step': z.tuple([]) }),
  claim: z.strictObject({ pending: z.tuple([]), interrupted: z.tuple([]) }),
})

function deletionBusy(): ApiSessionAgentError {
  return new RemoteError('session/agent-busy', 'This Session is being deleted.', { reason: 'deleting' })
}

/** Owns every operation that may create, resume, or configure a Web Agent. */
export class ApiSessionAgentController {
  private readonly resumes = new Map<SessionId, Promise<Agent>>()
  private readonly claims = new Map<SessionId, Promise<void>>()
  private readonly handles = new Map<SessionId, AgentHandle>()
  private readonly publications = new Map<SessionId, Set<Promise<void>>>()
  private readonly deletions = new Map<SessionId, Deletion>()
  private readonly imageAdmissionChains = new WeakMap<Agent, Promise<void>>()

  /** @param ctx - Host context carrying Agent, model, persistence, and Typert services. */
  constructor(private readonly ctx: Context) {}

  /**
   * Configure Session and Agent lookups for Typert.
   */
  initialize(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      if (this.handles.get(agent.id)?.agent === agent) this.handles.delete(agent.id)
    })
    ctx.on('session/disposed', (session) => {
      if (this.handles.get(session.id)?.agent.session === session) this.handles.delete(session.id)
    })
    ctx.typert.lookups.configure('agent', async (sessionId: SessionId) => {
      const found = await this.resolveAgent(sessionId)
      if ('error' in found) throw found.error
      return found.agent
    })
    ctx.typert.lookups.configure('session', async (sessionId: SessionId) => {
      const found = await this.resolveAgent(sessionId)
      if ('error' in found) throw found.error
      return found.agent.session
    })
    ctx.typert.contexts.configureHost('agent', async (sessionId: SessionId) => {
      const found = await this.resolveAgent(sessionId)
      if ('error' in found) throw found.error
      return found.agent.ctx
    })
  }

  /**
   * Retain only handles acquired by this controller.
   * @param handle - exact creation or resume result.
   * @returns the published Agent.
   */
  retain(handle: AgentHandle): Agent {
    this.handles.set(handle.agent.id, handle)
    return handle.agent
  }

  /**
   * Reject admission while a deletion owns this identity.
   * @param sessionId - identity about to receive work.
   */
  assertAdmission(sessionId: SessionId): void {
    if (this.deletions.has(sessionId)) throw deletionBusy()
  }

  /**
   * Track the whole publication, including Workspace attachment after the Agent is live.
   * @param sessionId - source or newly minted Session identity.
   * @returns a guard to release when publication settles.
   */
  publishing(sessionId: SessionId): Disposable {
    this.assertAdmission(sessionId)
    const pending = this.publications.get(sessionId) ?? new Set<Promise<void>>()
    const { promise, resolve } = Promise.withResolvers<void>()
    pending.add(promise)
    this.publications.set(sessionId, pending)
    return {
      [Symbol.dispose]: () => {
        pending.delete(promise)
        if (pending.size === 0) this.publications.delete(sessionId)
        resolve()
      },
    }
  }

  /**
   * Exclude new work synchronously. A rejected resume must not release a pending create.
   * @param sessionId - identity selected for deletion.
   * @returns the sole guard, held through registry publication or failure.
   */
  beginDeletion(sessionId: SessionId): Deletion {
    if (this.deletions.has(sessionId)) throw deleteUnavailable(sessionId, 'deleting')
    this.deletionTarget(sessionId)
    const deletion: Deletion = {
      settle: async (signal) => {
        signal.throwIfAborted()
        const pending = Promise.allSettled([
          this.resumes.get(sessionId), this.claims.get(sessionId), ...(this.publications.get(sessionId) ?? []),
        ])
        const cancelled = Promise.withResolvers<void>()
        const abort = (): void => { cancelled.reject(signal.reason) }
        signal.addEventListener('abort', abort, { once: true })
        try {
          await Promise.race([pending, cancelled.promise])
        } finally {
          signal.removeEventListener('abort', abort)
        }
      },
      [Symbol.dispose]: () => { this.deletions.delete(sessionId) },
    }
    this.deletions.set(sessionId, deletion)
    return deletion
  }

  /**
   * Find the deletion responsible for a disposal, excluding later same-id lifecycles.
   * @param session - lifecycle being retired.
   * @returns the owning deletion if this exact Session is being retired.
   */
  removalOf(session: Session): Deletion | undefined {
    const deletion = this.deletions.get(session.id)
    return deletion?.retiring === session ? deletion : undefined
  }

  private deletionTarget(sessionId: SessionId): { live: Agent | undefined; attached: Session | undefined } {
    const live = this.ctx.agents.get(sessionId)
    const attached = this.ctx.sessions.get(sessionId)
    if (live?.session.header.origin === 'subagent' || attached?.header.origin === 'subagent') {
      throw deleteUnavailable(sessionId, 'subagent-owned')
    }
    if (live?.status === 'running') throw deleteUnavailable(sessionId, 'running')
    return { live, attached }
  }

  /**
   * Check running state and the ownership of both registries immediately before disposal.
   * @param sessionId - Session under the deletion fence.
   * @returns the exact idle handle or undefined for a detached Session.
   */
  idleOwner(sessionId: SessionId): AgentHandle | undefined {
    const { live, attached } = this.deletionTarget(sessionId)
    const handle = this.handles.get(sessionId)
    if (live === undefined && attached === undefined && handle === undefined) return undefined
    if (handle === undefined) throw deleteUnavailable(sessionId, 'foreign-agent')
    if (handle.agent !== live || attached !== live.session) throw deleteUnavailable(sessionId, 'stale-handle')
    if (live.inbox.nextTurn.length > 0 || live.inbox.nextStep.length > 0) throw pendingInput()
    return handle
  }

  /**
   * Observe the durable inbox without activating an Agent, before verified deletion excludes readers.
   * @param sessionId - detached Session under the admission fence.
   * @param expected - identity supplied by confirmation, when present.
   * @param signal - cancellation before reservation.
   * @returns the exact revision to verify under the reservation, or null for absence.
   */
  async checkColdInbox(
    sessionId: SessionId, expected: SessionLifecycle | undefined, signal: AbortSignal,
  ): Promise<SessionPersistenceRevision | null> {
    try {
      using observation = await this.ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal })
      const { source, revision, header, cursor } = observation
      if (source !== 'prepared' || revision === undefined) throw pendingInput()
      if (expected !== undefined && expected !== coldLifecycle(header, revision)) throw deleteUnavailable(sessionId, 'stale-handle')
      if (header.origin === 'subagent') throw deleteUnavailable(sessionId, 'subagent-owned')
      // An empty log cannot have accepted a message, even on a Host without an inbox provider.
      if (cursor !== -1) {
        const inbox = observation.data.getState('inbox')
        if (!inbox?.meta.registered || inbox.meta.error || inbox.meta.seq !== cursor
          || !emptyInbox.safeParse(inbox.value).success) throw pendingInput()
      }
      return revision
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return null
      if (error instanceof RemoteError) throw error
      throw pendingInput()
    }
  }

  /**
   * Claim the true idle phase through preflight. Public status stays idle during maintenance.
   * @param handle - controller-owned Agent selected for retirement.
   * @param deletion - admission fence for this lifecycle.
   * @param signal - cancellation before retirement.
   * @returns the final flushed revision under the idle owner's lease, or null for absence.
   */
  async retireIdle(handle: AgentHandle, deletion: Deletion, signal: AbortSignal): Promise<SessionPersistenceRevision | null> {
    const sessionId = handle.agent.id
    let admission: Promise<{ disposal: Promise<void>; revision: SessionPersistenceRevision | null }>
    try {
      admission = handle.agent.runMaintenance(async (activity) => {
        await this.ctx.workspaceRegistry.checkSingleSessionDeletion(sessionId, signal)
        await this.ctx.sessions.flush(handle.agent.session)
        const stored = await this.ctx.get('sessionPersistence')?.stat(sessionId, { signal })
        signal.throwIfAborted()
        if (activity.aborted) throw deleteUnavailable(sessionId, 'running')
        if (this.idleOwner(sessionId) !== handle) throw deleteUnavailable(sessionId, 'stale-handle')
        deletion.retiring = handle.agent.session
        // Start teardown before yielding the phase. Disposal waits for this task to finish.
        return { disposal: handle.dispose(), revision: stored?.revision ?? null }
      })
    } catch {
      // Only failure to claim the idle phase throws synchronously.
      throw deleteUnavailable(sessionId, 'running')
    }
    const { disposal, revision } = await admission
    await disposal
    if (deletion.cold !== undefined && revision !== null) {
      deletion.cold = { ...deletion.cold, lifecycle: coldLifecycle(handle.agent.session.header, revision) }
    }
    return revision
  }

  /**
   * Resolve or resume one ordinary Session, deduplicating concurrent resumes.
   * @param sessionId - ordinary Session identity.
   * @returns the live Agent or a stable Session-domain failure.
   */
  async resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult> {
    return this.resolve(sessionId)
  }

  /**
   * Resolve one ordinary Session from an already-retained exact observation.
   * @param observation - Host-owned observation whose preparation stays pinned through setup.
   * @returns the live Agent or a stable Session-domain failure.
   */
  async resolveObservedAgent(observation: SessionObservation): Promise<ApiSessionAgentResult> {
    return this.resolve(observation.header.id, observation)
  }

  private async resolve(
    sessionId: SessionId,
    observation?: SessionObservation,
  ): Promise<ApiSessionAgentResult> {
    if (this.deletions.has(sessionId)) return { error: deletionBusy() }
    const live = this.liveAgent(sessionId)
    if (live !== undefined) return live
    const attached = this.ctx.sessions.get(sessionId)
    if (attached !== undefined && hasApiSessionSubagentOwner(attached)) {
      return { error: apiSessionSubagentOwnershipError(sessionId) }
    }

    let resume = this.resumes.get(sessionId)
    if (resume === undefined) {
      resume = this.resume(sessionId, observation).finally(() => { this.resumes.delete(sessionId) })
      this.resumes.set(sessionId, resume)
    }
    try {
      const agent = await resume
      if (this.deletions.has(sessionId)) return { error: deletionBusy() }
      // A shared resume can publish an identity that subagent routing adopts
      // before every waiter observes it; apply the live ownership policy again.
      const published = this.liveAgent(sessionId)
      return published ?? { agent }
    } catch (error: unknown) {
      if (error instanceof ApiSessionNotFound) {
        return { error: new RemoteError('session/not-found', error.message, { sessionId }) }
      }
      if (error instanceof ApiSessionSubagentOwnership) {
        return { error: apiSessionSubagentOwnershipError(error.sessionId) }
      }
      if (this.deletions.has(sessionId)) return { error: deletionBusy() }
      const raced = this.liveAgent(sessionId)
      if (raced !== undefined) return raced
      const racedSession = this.ctx.sessions.get(sessionId)
      if (racedSession !== undefined && hasApiSessionSubagentOwner(racedSession)) {
        return { error: apiSessionSubagentOwnershipError(sessionId) }
      }
      if (error instanceof Error && error.name === 'SessionAlreadyOwnedError') {
        return { error: new RemoteError('session/writer-held', error.message, { sessionId }) }
      }
      return {
        error: new RemoteError(
          'gateway/internal',
          `resume failed for session "${sessionId}": ${String(error)}`,
          {},
        ),
      }
    }
  }

  /**
   * Create a Session for a new conversation, reusing the named blank Session
   * while it is still reusable. A reused Session runs the requested preset, or
   * the configured default when the request names none; the preset it recorded
   * is not resolved, and a change is logged as `agent-preset/selected` before
   * the Agent is published. A named Session that has started a turn, fails the
   * caller's placement rule, or is written by another owner stays unchanged,
   * and a new Session is created instead. Requests naming one identity run in
   * arrival order, including their preset resolution, and check the named
   * Session's directory and ownership before resolving the preset.
   * @param request - optional Session to reuse, directory, preset, and placement rule.
   * @param publication - optional caller lifetime extending admission through Workspace attachment.
   * @returns the reused or created Session and the preset it ran when this request finished.
   * @throws ApiSessionCwdConflict when the named Session belongs to another directory.
   * @throws ApiSessionSubagentOwnership when subagent routing owns the named Session.
   * @throws RemoteError `agent-preset/no-default` when a preset is required but none was selected or configured,
   * or `agent-preset/not-found` or `agent-preset/invalid` for an unavailable preset.
   * @throws ApiSessionPresetConflict when no roster is composed and the request names a preset for a reused Session.
   */
  async createSession(request: ApiSessionCreateRequest, publication?: PublicationScope): Promise<ApiSessionCreated> {
    const named = request.sessionId
    if (named === undefined) {
      return this.created(await this.createMinted(request.cwd, await this.composeAgent(request.agentPreset), publication))
    }
    this.assertAdmission(named)
    publication?.use(this.publishing(named))
    return this.inOrder(named, async () => this.created(await this.claim(named, request, publication)))
  }

  /**
   * Read the current Agent preset from the Session projection.
   * @param session - live Session whose projection state is available.
   * @returns the current preset, or undefined without a preset service or recorded selection.
   */
  presetForSession(session: Session): string | undefined {
    return this.ctx.get('agentPresets')?.presetForSession(session) ?? undefined
  }

  /**
   * Serialize image admission and model selection for one Agent.
   * @param agent - live Agent that owns the serialization chain.
   * @param operation - asynchronous operation admitted after prior work settles.
   * @returns the operation result or rejection.
   */
  serializeImageAdmission<Value>(agent: Agent, operation: () => Promise<Value>): Promise<Value> {
    const result = (this.imageAdmissionChains.get(agent) ?? Promise.resolve()).then(operation)
    this.imageAdmissionChains.set(agent, result.then(() => undefined, () => undefined))
    return result
  }

  /**
   * Resolve the preset id and pre-publication Agent setup for a create or resume.
   * @param presetId - requested preset or the configured default when omitted.
   * @returns the resolved preset identity and Agent setup callback.
   */
  async composeAgent(presetId: string | undefined): Promise<ApiSessionComposition> {
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) {
      return { setup: (agentCtx) => { installModelSelection(agentCtx) } }
    }
    const resolvedId = (await presets.resolve(presetId)).id
    return {
      agentPreset: resolvedId,
      setup: async (agentCtx) => {
        installModelSelection(agentCtx)
        await presets.mount(agentCtx, resolvedId)
      },
    }
  }

  private liveAgent(sessionId: SessionId): ApiSessionAgentResult | undefined {
    const agent = this.ctx.agents.get(sessionId)
    if (agent === undefined) return undefined
    return hasApiSessionSubagentOwner(agent.session)
      ? { error: apiSessionSubagentOwnershipError(sessionId) }
      : { agent }
  }

  private async resume(sessionId: SessionId, supplied?: SessionObservation): Promise<Agent> {
    if (supplied !== undefined) return this.resumeObserved(sessionId, supplied)
    try {
      using observation = await this.ctx.sessionQuery.observeSession(sessionId)
      return await this.resumeObserved(sessionId, observation)
    } catch (error: unknown) {
      if (error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new ApiSessionNotFound(`session "${sessionId}" not found`)
      }
      throw error
    }
  }

  private async resumeObserved(
    sessionId: SessionId,
    observation: SessionObservation,
  ): Promise<Agent> {
    if (observation.header.id !== sessionId || observation.header.cwd === undefined) {
      throw new ApiSessionNotFound(`session "${sessionId}" not found`)
    }
    if (hasApiSessionSubagentOwner({ header: observation.header })) {
      throw new ApiSessionSubagentOwnership(sessionId)
    }
    const composition = await this.composeAgent(this.presetForObservation(observation))
    const published = this.ctx.sessions.get(sessionId)
    if (published !== undefined && hasApiSessionSubagentOwner(published)) {
      throw new ApiSessionSubagentOwnership(sessionId)
    }
    return this.retain(await this.ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: this.agentOptions(),
      setup: composition.setup,
    }))
  }

  private async inOrder<Value>(sessionId: SessionId, operation: () => Promise<Value>): Promise<Value> {
    const result = (this.claims.get(sessionId) ?? Promise.resolve()).then(operation)
    const settled = result.then(() => undefined, () => undefined)
    this.claims.set(sessionId, settled)
    try {
      return await result
    } finally {
      if (this.claims.get(sessionId) === settled) this.claims.delete(sessionId)
    }
  }

  /** @returns the reused Session, a new Session under `sessionId` when none is stored, or a new Session under a minted identity. */
  private async claim(sessionId: SessionId, request: ApiSessionCreateRequest, publication?: PublicationScope): Promise<Agent> {
    const attached = this.ctx.sessions.get(sessionId)
    const live = this.ctx.agents.get(sessionId)
    if (attached !== undefined && hasApiSessionSubagentOwner(attached)) {
      throw new ApiSessionSubagentOwnership(sessionId)
    }
    if (live !== undefined) {
      if (!await this.namesDirectory(live.session.header.cwd, request.cwd)) {
        throw new ApiSessionCwdConflict(live.id, request.cwd, live.session.header.cwd)
      }
      const composition = await this.composeAgent(request.agentPreset)
      return await this.reuseLive(live, request, composition) ?? this.createMinted(request.cwd, composition, publication)
    }
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId)
    } catch (error: unknown) {
      if (!(error instanceof SessionQueryError) || error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
      return this.createAgent(sessionId, request.cwd, await this.composeAgent(request.agentPreset))
    }
    let reusable: boolean
    {
      using observed = observation
      if (hasApiSessionSubagentOwner({ header: observed.header })) {
        throw new ApiSessionSubagentOwnership(sessionId)
      }
      if (!await this.namesDirectory(observed.header.cwd, request.cwd)) {
        throw new ApiSessionCwdConflict(sessionId, request.cwd, observed.header.cwd)
      }
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      reusable = request.reusable(sessionId) && !observed.events.some(event => event.type === 'turn/start')
    }
    const composition = await this.composeAgent(request.agentPreset)
    if (!reusable) return this.createMinted(request.cwd, composition, publication)
    this.assertPresetApplicable(sessionId, request.agentPreset)
    try {
      return this.retain(await this.ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions: this.agentOptions(),
        setup: this.reuseSetup(composition),
      }))
    } catch (error: unknown) {
      if (error instanceof ApiSessionStartedSinceObserved) return this.createMinted(request.cwd, composition, publication)
      if (!(error instanceof Error) || error.name !== 'SessionAlreadyOwnedError') throw error
      // Another resume in this process may hold the writer for the Agent it published.
      if (this.ctx.agents.get(sessionId) === undefined) return this.createMinted(request.cwd, composition, publication)
      return this.claim(sessionId, request, publication)
    }
  }

  /** @returns the live blank Session under the requested preset, or undefined when it cannot be reused. */
  private async reuseLive(
    live: Agent,
    request: ApiSessionCreateRequest,
    composition: ApiSessionComposition,
  ): Promise<Agent | undefined> {
    if (!request.reusable(live.id) || !this.isBlank(live.session)) return undefined
    this.assertPresetApplicable(live.id, request.agentPreset)
    const current = this.presetForSession(live.session)
    const presets = this.ctx.get('agentPresets')
    const target = composition.agentPreset
    if (presets === undefined || target === undefined || target === current) return live
    try {
      await presets.select(live, target)
    } catch (error: unknown) {
      if (remoteErrorOf(error)?.code !== 'agent-preset/locked') throw error
      return undefined
    }
    return live
  }

  /** Setup that re-checks blankness under the acquired writer, then records a preset change before publication. */
  private reuseSetup(composition: ApiSessionComposition): AgentSetup {
    return async (agentCtx, agent) => {
      if (!this.isBlank(agent.session)) throw new ApiSessionStartedSinceObserved()
      const commit = await composition.setup(agentCtx, agent)
      const target = composition.agentPreset
      if (target !== undefined && this.presetForSession(agent.session) !== target) {
        agent.session.append('agent-preset/selected', { agentPreset: target })
      }
      return commit
    }
  }

  /** Whether no turn has started or is running. */
  private isBlank(session: Session): boolean {
    const boundary = this.ctx.agents.turnBoundaryOf(session)
    return boundary.openTurnStartSeq === null && boundary.lastTurn === 0
  }

  /** Without a roster, reuse cannot apply a named preset. */
  private assertPresetApplicable(sessionId: SessionId, requested: string | undefined): void {
    if (requested === undefined || this.ctx.get('agentPresets') !== undefined) return
    throw new ApiSessionPresetConflict(sessionId, requested)
  }

  private created(agent: Agent): ApiSessionCreated {
    return { agent, agentPreset: this.presetForSession(agent.session) }
  }

  private createMinted(cwd: string, composition: ApiSessionComposition, publication?: PublicationScope): Promise<Agent> {
    const id = brandString<SessionId>(`session-${randomUUID()}`)
    this.assertAdmission(id)
    publication?.use(this.publishing(id))
    return this.createAgent(id, cwd, composition)
  }

  private async createAgent(sessionId: SessionId, cwd: string, composition: ApiSessionComposition): Promise<Agent> {
    try {
      await mkdir(cwd, { recursive: true })
    } catch (error: unknown) {
      throw new Error(`failed to ensure project directory "${cwd}": ${String(error)}`, { cause: error })
    }
    return this.retain(await this.ctx.agents.create({
      sessionId,
      agentOptions: this.agentOptions(),
      meta: {
        cwd: await this.canonical(cwd),
        ...(composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset }),
      },
      setup: composition.setup,
    }))
  }

  /** The canonical spelling of a project directory, which new headers record; see SessionHeader.cwd. */
  private async canonical(cwd: string): Promise<string> {
    const fs = this.ctx.get('fs')
    return fs === undefined ? cwd : fs.processPath(await fs.resolve(cwd))
  }

  /**
   * Whether a request names the directory a Session header records: by the recorded spelling, or by a
   * spelling such as a symlink whose canonical form the header records.
   */
  private async namesDirectory(recorded: string | undefined, requested: string): Promise<boolean> {
    return recorded === requested || (recorded !== undefined && recorded === await this.canonical(requested))
  }

  /**
   * Agent options every Agent this controller creates or resumes receives.
   * @returns options whose provider, model, and reasoning effort are read from the default selection on each access.
   */
  agentOptions(): AgentOptions {
    const defaults = this.ctx.agentDefaultModel
    // A Session that records no selection or request follows default changes.
    return {
      get provider() { return defaults.currentSelection().provider },
      get model() { return defaults.currentSelection().model },
      get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
    }
  }

  /**
   * Read the current Agent preset from an all-projections observation.
   * @param observation - exact Session observation carrying its projection snapshot.
   * @returns the current preset, or undefined when the capability is absent.
   */
  presetForObservation(observation: SessionObservation): string | undefined {
    if (observation.projections === undefined) {
      throw new Error('api-session: Agent activation requires a projected Session observation')
    }
    return observation.projections.values.agentPreset ?? undefined
  }
}
