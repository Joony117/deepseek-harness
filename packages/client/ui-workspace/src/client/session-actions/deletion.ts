/** Workspace-owned confirmation identities and the single in-flight Session batch. */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionLifecycle } from '@deepseek-ai/dsh-api-session-controller/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  DeleteBatch, DeleteSessionInjected, SessionBatch, SessionDeleteConfirmInjected, SessionDeleteConfirmRequest,
  SessionDeleteFailure, SessionVersions, WorkspaceBrowserInjected,
} from '../contract/slots.ts'

type SessionActions = Pick<DeleteSessionInjected, 'requestSessionDelete'>
  & Omit<SessionDeleteConfirmInjected, 'hooks'>
  & SessionDeleteConfirmInjected['hooks']
  & Pick<WorkspaceBrowserInjected, 'deleteSessions' | 'dismissDeleteBatch'>
  & {
    sessionVersions: HostObservable<SessionVersions | null>
    sessionBatch: HostObservable<SessionBatch | null>
    reconcile: (list: SessionListState) => void
    removed: (id: SessionId) => void
    reset: (available: boolean) => void
    dispose: () => void
    runArchive: (archive: () => Promise<void>) => Promise<void>
  }

/**
 * Bind destructive actions to observed catalog revisions without retaining Session scopes.
 * @param remove - Recheck live permissions and dispatch one eligible Session to the Host.
 * @returns Sources and actions for one Workspace plugin lifetime.
 */
export function createSessionActions(
  remove: (id: SessionId, expectedLifecycle: SessionLifecycle) => Promise<SessionDeleteFailure | undefined>,
): SessionActions {
  const sessionVersions = createSnapshotStore<SessionVersions | null>(null)
  const deleteRequest = createSnapshotStore<SessionDeleteConfirmRequest | null>(null)
  const sessionBatch = createSnapshotStore<SessionBatch | null>(null)
  let serial = 0
  let previous: SessionListState | undefined
  let versions: SessionVersions = new Map()
  let connected = true
  let disposed = false
  let singlePending = false

  const publish = (): void => {
    const current = !disposed && connected && previous?.phase === 'ready' && previous.state === 'idle'
    sessionVersions.set(current ? versions : null)
    const request = deleteRequest.getSnapshot()
    if (request && (!current || versions.get(request.sessionId) !== request.version)) deleteRequest.set(null)
  }
  const reconcile = (list: SessionListState): void => {
    if (list === previous) return
    // A removal can invalidate a version before the batched list publication arrives.
    if (list.ids !== previous?.ids || list.byId !== previous.byId || list.ids.length !== versions.size) {
      const existingVersion = (id: SessionId): number | undefined => {
        const before = previous?.byId[id]
        const row = list.byId[id]
        if (row !== before && (row?.updatedAt !== before?.updatedAt || row?.lifecycle !== before?.lifecycle)) return undefined
        return versions.get(id)
      }
      if (list.ids.length !== versions.size || list.ids.some(id => existingVersion(id) === undefined)) {
        const next = new Map<SessionId, number>()
        for (const id of list.ids) next.set(id, existingVersion(id) ?? ++serial)
        versions = next
      }
    }
    previous = list
    publish()
  }
  // The list owner batches structural changes. Remove and re-add can produce just one projection.
  const removed = (id: SessionId): void => {
    if (!versions.has(id)) return
    const next = new Map(versions)
    next.delete(id)
    versions = next
    publish()
  }
  const reset = (available: boolean): void => {
    connected = available
    versions = new Map()
    previous = undefined
    publish()
  }
  const requestSessionDelete = (sessionId: SessionId, displayTitle: string): void => {
    const version = sessionVersions.getSnapshot()?.get(sessionId)
    const expectedLifecycle = previous?.byId[sessionId]?.lifecycle
    if (version === undefined || expectedLifecycle === undefined
      || deleteRequest.getSnapshot() || sessionBatch.getSnapshot() || singlePending) return
    deleteRequest.set({ sessionId, displayTitle, version, expectedLifecycle })
  }
  const settleSessionDelete = (request: SessionDeleteConfirmRequest): void => {
    if (deleteRequest.getSnapshot() === request) deleteRequest.set(null)
  }
  const stale: SessionDeleteFailure = { reason: 'stale-handle', message: '' }
  const dispatch = (target: SessionDeleteConfirmRequest) => {
    if (sessionVersions.getSnapshot()?.get(target.sessionId) !== target.version
      || previous?.byId[target.sessionId]?.lifecycle !== target.expectedLifecycle) return stale
    return remove(target.sessionId, target.expectedLifecycle)
  }
  const deleteSession = async (request: SessionDeleteConfirmRequest): Promise<SessionDeleteFailure | undefined> => {
    if (singlePending || sessionBatch.getSnapshot() || deleteRequest.getSnapshot() !== request) return stale
    singlePending = true
    try {
      return await dispatch(request)
    } finally {
      singlePending = false
    }
  }
  const deleteSessions = async (
    requested: readonly SessionDeleteConfirmRequest[], retry: DeleteBatch | null,
  ): Promise<void> => {
    if (disposed || singlePending || deleteRequest.getSnapshot() || sessionBatch.getSnapshot() !== retry
      || retry?.pending) return
    // A retry can only narrow the outstanding failures. Never dispatch a successful ID twice.
    const outstanding = retry && new Set(retry.targets)
    const seen = new Set<SessionId>()
    const targets = requested.filter((target) => {
      if (seen.has(target.sessionId) || (outstanding && !outstanding.has(target))) return false
      seen.add(target.sessionId)
      return true
    })
    if (targets.length === 0) return
    const original = retry?.original ?? targets
    const batch: DeleteBatch = { kind: 'delete', pending: true, original, targets, failures: new Map() }
    sessionBatch.set(batch)
    const failures = new Map(retry?.failures)
    for (const target of targets) {
      if (sessionBatch.getSnapshot() !== batch) return
      try {
        const failure = await dispatch(target)
        if (failure === undefined) failures.delete(target.sessionId)
        else failures.set(target.sessionId, failure)
      } catch (reason: unknown) {
        failures.set(target.sessionId, { message: reason instanceof Error ? reason.message : String(reason) })
      }
    }
    if (sessionBatch.getSnapshot() !== batch) return
    const remaining = original.filter(target => failures.has(target.sessionId))
    sessionBatch.set(remaining.length === 0 ? null : { ...batch, pending: false, targets: remaining, failures })
  }
  const dismissDeleteBatch = (batch: DeleteBatch): void => {
    if (!batch.pending && sessionBatch.getSnapshot() === batch) sessionBatch.set(null)
  }
  const runArchive = async (archive: () => Promise<void>): Promise<void> => {
    if (disposed || singlePending || sessionBatch.getSnapshot() || deleteRequest.getSnapshot()) return
    const batch = { kind: 'archive' } as const
    sessionBatch.set(batch)
    try {
      await archive()
    } finally {
      if (sessionBatch.getSnapshot() === batch) sessionBatch.set(null)
    }
  }
  const dispose = (): void => {
    disposed = true
    reset(false)
    sessionBatch.set(null)
  }
  return {
    sessionVersions, deleteRequest, sessionBatch, reconcile, removed, reset, dispose,
    requestSessionDelete, settleSessionDelete, deleteSession, deleteSessions, dismissDeleteBatch, runArchive,
  }
}
