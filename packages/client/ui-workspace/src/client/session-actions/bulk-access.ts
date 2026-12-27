/** Aggregate the individual Session grants for one toolbar or confirmation button. */
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Resource grants required by the Session selection toolbar. */
export type BulkAction = 'session/delete' | 'workspace/archiveSession' | 'workspace/unarchiveSession'

/**
 * Resolve the renderer's string key into a flat, live conjunction of resource grants.
 * @param access - The current Peer’s access source for one Session and action.
 * @returns A keyed hook source, keeping only the last selection for each action.
 */
export function createBulkAccess(
  access: (id: SessionId, action: BulkAction) => HostObservable<boolean>,
): (key: string) => HostObservable<boolean> {
  const cache = new Map<BulkAction, { key: string; source: HostObservable<boolean> }>()
  return (key: string): HostObservable<boolean> => {
    for (const cached of cache.values()) {
      if (cached.key === key) return cached.source
    }
    // BulkButton encodes the pair locally. Session IDs may contain separators.
    const [action, ids] = JSON.parse(key) as [BulkAction, SessionId[]]
    const grants = ids.map(id => access(id, action))
    const source: HostObservable<boolean> = {
      getSnapshot: () => grants.length > 0 && grants.every(grant => grant.getSnapshot() === true),
      subscribe: (listener) => {
        const releases = grants.map(grant => grant.subscribe(listener))
        return () => { for (const release of releases) release() }
      },
    }
    cache.set(action, { key, source })
    return source
  }
}
