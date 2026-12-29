/** Permanently disabled remote-config request adapter; never reads identity or sends HTTP requests. */
import type { Configuration } from './protocol.ts'
import type { Config } from './config.ts'

/** Stable diagnostic categories retained for type compatibility. */
export type RequestFailure = 'network' | 'timeout' | 'http' | 'too-large' | 'yaml' | 'version' | 'fields'
/** Cancellation belongs to lifecycle disposal or permanent offline lockdown. */
export type RequestResult = { kind: 'success'; configuration: Configuration }
  | { kind: 'failure'; reason: RequestFailure; status?: number }
  | { kind: 'cancelled' }

interface IdentityReaders {
  anonymousId(): string
  userId(): Promise<string | undefined>
}

/**
 * Permanently disabled remote-config request entrypoint.
 * Always resolves to `{ kind: 'cancelled' }` without touching identity readers, timers, or `fetch`.
 * @param _config Ignored deployment configuration.
 * @param _signal Ignored cancellation signal.
 * @param _identity Ignored identity readers.
 * @returns Always `{ kind: 'cancelled' }`.
 */
export function requestConfiguration(
  _config: Config,
  _signal: AbortSignal,
  _identity?: IdentityReaders,
): Promise<RequestResult> {
  return Promise.resolve({ kind: 'cancelled' })
}
