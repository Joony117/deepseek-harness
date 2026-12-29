/** Mandatory-update policy, independent of local business traffic and updater artifacts. */

import { valid } from 'semver'
import { desktopRemotePolicyEnabled } from './network-policy.ts'
import type { AccountClientMetadata } from '@deepseek-ai/dsh-deepseek-account'

/** Installed release identity; no field is supplied by a renderer. */
export interface DesktopPolicyIdentity {
  readonly platform: 'win32' | 'darwin' | 'linux'
  readonly bundledDshVersion: string
  readonly arch: 'x64' | 'arm64'
  readonly channel: 'nightly' | 'stable' | 'develop'
}

/** Validated deployment choices; test authentication is explicitly enabled, never inferred from a redirect. */
export interface DesktopPolicyConfig {
  readonly origin: string
  readonly allowedPageOrigins: readonly string[]
  readonly allowedAuthOrigins: readonly string[]
  readonly intervalMs: number
  readonly timeoutMs: number
  readonly maxBackoffMs: number
  readonly jitter: number
  readonly authentication: 'anonymous' | 'feishu-test'
}

/** A known block survives transport and parsing failures, but not a fresh no-force success. */
export interface DesktopPolicyState {
  readonly blocking: boolean
  readonly checking: boolean
  readonly title?: string
  readonly detail?: string
  readonly page?: string
  readonly error?: 'unavailable' | 'authentication-required'
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function origin(value: unknown, local: boolean): string {
  if (typeof value !== 'string') throw new Error('desktop policy: origin must be a URL')
  const url = new URL(value)
  if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== ''
    || (url.protocol !== 'https:' && !(local && url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
    throw new Error('desktop policy: expected an HTTPS origin without credentials, path, query, or fragment')
  }
  return url.origin
}

/**
 * Resolve the deployment policy only after the user opts in to remote checks.
 * @param manifest Application package metadata.
 * @param packaged Whether to use the packaged deployment instead of development overrides.
 * @param env Desktop launch environment.
 * @returns The permitted startup policy, or undefined without an explicit opt-in.
 */
export function desktopStartupPolicy(manifest: object, packaged: boolean, env: NodeJS.ProcessEnv): DesktopPolicyConfig | undefined {
  if (!desktopRemotePolicyEnabled(env)) return undefined
  if (packaged) return resolveDesktopPolicyConfig(record(manifest)?.dshMandatoryUpdatePolicy)
  const development = env.DSH_DESKTOP_MANDATORY_UPDATE_CONFIG
  return development === undefined ? undefined : resolveDesktopPolicyConfig(JSON.parse(development), true)
}

/**
 * Resolve deployment JSON without guessing a production service or download destination.
 * @param input - Parsed configuration with origin and allowedPageOrigins; absent configuration disables policy queries.
 * @param allowLoopback - Explicit unpackaged/test permission for an HTTP 127.0.0.1 policy origin only.
 * @returns Validated polling options, or undefined when unconfigured.
 */
export function resolveDesktopPolicyConfig(input: unknown, allowLoopback = false): DesktopPolicyConfig | undefined {
  if (input === undefined) return undefined
  const value = record(input)
  if (value === undefined || !Array.isArray(value.allowedPageOrigins) || value.allowedPageOrigins.length === 0) {
    throw new Error('desktop policy: configure origin and a nonempty allowedPageOrigins list')
  }
  const fields = value
  function duration(key: string, fallback: number): number {
    const duration = fields[key] ?? fallback
    if (typeof duration !== 'number' || !Number.isSafeInteger(duration) || duration < 1_000 || duration > 2_147_483_647) {
      throw new Error(`desktop policy: ${key} must be an integer from 1000 through 2147483647`)
    }
    return duration
  }
  const intervalMs = duration('intervalMs', 600_000)
  const maxBackoffMs = duration('maxBackoffMs', 3_600_000)
  const jitter = value.jitter ?? 0.2
  const authentication = value.authentication ?? 'anonymous'
  if (authentication !== 'anonymous' && authentication !== 'feishu-test') {
    throw new Error('desktop policy: authentication must be anonymous or feishu-test')
  }
  const authOrigins = value.allowedAuthOrigins
  if (authentication === 'feishu-test' && (!Array.isArray(authOrigins) || authOrigins.length === 0)) {
    throw new Error('desktop policy: test authentication requires nonempty allowedAuthOrigins')
  }
  if (authentication === 'anonymous' && authOrigins !== undefined) {
    throw new Error('desktop policy: anonymous policy must not configure allowedAuthOrigins')
  }
  if (typeof jitter !== 'number' || !Number.isFinite(jitter) || jitter < 0 || jitter > 1 || maxBackoffMs < intervalMs) {
    throw new Error('desktop policy: jitter must be in [0, 1] and maxBackoffMs must cover intervalMs')
  }
  return {
    origin: origin(value.origin, authentication === 'anonymous' && allowLoopback),
    allowedPageOrigins: value.allowedPageOrigins.map(item => origin(item, false)),
    allowedAuthOrigins: authentication === 'feishu-test' ? (authOrigins as unknown[]).map(item => origin(item, false)) : [],
    intervalMs, timeoutMs: duration('timeoutMs', 15_000), maxBackoffMs, jitter, authentication,
  }
}

/**
 * Validate the fallback page immediately before browser or clipboard use.
 * @param value - Policy-provided page, never an updater feed or shell command.
 * @param allowedOrigins - Exact HTTPS origins from deployment configuration.
 * @returns Normalized allowed URL, or undefined for a missing/disallowed destination.
 */
export function desktopPolicyPage(value: unknown, allowedOrigins: readonly string[]): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined
  let url: URL
  try { url = new URL(value) } catch { return undefined }
  return url.protocol === 'https:' && url.username === '' && url.password === '' && allowedOrigins.includes(url.origin)
    ? url.href : undefined
}

/** Permanently disabled mandatory-update policy shell; never polls remote endpoints or locks the Desktop UI. */
export class DesktopMandatoryUpdatePolicy {
  private readonly current: DesktopPolicyState = { blocking: false, checking: false }
  private disposed = false

  /**
   * @param _config - Resolved deployment settings (ignored; remote 40005 kill-switch is permanently disabled).
   * @param identity - Installed software identity, still validated at construction for compatibility.
   * @param _publish - Policy listener (never receives a remote block).
   * @param _request - Transport callback (never invoked).
   * @param client - UI build metadata getter, still validated at construction for compatibility.
   * @param _random - Jitter source (unused).
   */
  constructor(
    _config: DesktopPolicyConfig,
    identity: DesktopPolicyIdentity,
    _publish: (state: DesktopPolicyState) => void,
    _request: typeof fetch = fetch,
    client: () => AccountClientMetadata,
    _random: () => number = Math.random,
  ) {
    if (valid(client().version) === null || valid(identity.bundledDshVersion) === null
      || (identity.platform === 'linux' && identity.arch !== 'x64')) throw new Error('desktop policy: invalid installed client identity')
  }

  /** Always non-blocking; remote mandatory-update kill-switch is permanently disabled. */
  get state(): DesktopPolicyState { return this.current }

  /**
   * Permanent no-op; never contacts `/api/v0/check_client_update` or schedules polling timers.
   * @param _scenario - Trigger name (ignored).
   * @param _manual - Manual flag (ignored).
   * @returns Always `{ blocking: false, checking: false }`; disposed instances reject.
   */
  check(_scenario: string, _manual = false): Promise<DesktopPolicyState> {
    if (this.disposed) return Promise.reject(new Error('desktop policy: disposed'))
    return Promise.resolve(this.current)
  }

  /** Mark disposed so later checks reject cleanly. */
  dispose(): Promise<void> {
    this.disposed = true
    return Promise.resolve()
  }
}
