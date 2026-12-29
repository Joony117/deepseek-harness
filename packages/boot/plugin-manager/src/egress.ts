/** Destination checks shared by the market, package commands and registry lookups. */
import {
  isDestinationAllowed, isLocalOnlyEnabled, isUrlDestinationAllowed, resolveProcessLocalOnlyPolicy,
} from '@deepseek-ai/dsh-http-proxy'
import type { NpmFileSource } from '@deepseek-ai/dsh-plugin-detail/types'
import type { ParsedInstallSpec } from './install-spec.ts'

export { isLocalOnlyEnabled as isLocalOnlyMode }

/**
 * Check a bare hostname or IP literal without assuming a port.
 * @param hostname - destination without a port.
 * @param env - Host settings for this operation.
 * @returns whether a port-independent rule permits the host.
 */
export function isAllowedEgressHost(hostname: string, env: Readonly<NodeJS.ProcessEnv> = process.env): boolean {
  return isDestinationAllowed(hostname, undefined, resolveProcessLocalOnlyPolicy(env))
}

/** Diagnostic shared by non-interactive callers and package operations. */
export const LOCAL_ONLY_REASON = 'Local-only mode blocked this plugin request. Allow its host in DSH_EGRESS_ALLOW_HOSTS or set DSH_LOCAL_ONLY=0.'

/**
 * Require a concrete, permitted registry before contacting a package server.
 * @param url - Registry URL or the unresolved profile default.
 * @returns Whether a registry query may run. An implicit registry cannot be trusted in local-only mode.
 */
export function allowedRegistry(url: string | null | undefined): boolean {
  if (!isLocalOnlyEnabled()) return true
  const parsed = url ? URL.parse(url) : null
  return parsed !== null && ['http:', 'https:'].includes(parsed.protocol) && isUrlDestinationAllowed(parsed)
}

/**
 * Check direct install URLs and paths separately from the registry used for dependencies.
 * @param target - Parsed direct install target, before any Git probe.
 * @returns Whether the target can be passed to a package command independently of its registry.
 */
export function allowedPackageSource(target: ParsedInstallSpec): boolean {
  if (!isLocalOnlyEnabled()) return true
  if (target.kind === 'registry') return !/[:/\\]/u.test(target.range ?? '')
  if (target.kind === 'path' || (target.kind === 'tarball' && target.path !== undefined)) {
    return !/^[\\/]{2}/u.test(target.path ?? '')
  }
  if (target.kind === 'git' && /^git\+file:\/\//iu.test(target.spec)) {
    const local = URL.parse(target.spec.slice(4))
    return local !== null && !local.hostname && !/^\/(?:\/|%2f|%5c)/iu.test(local.pathname)
  }
  if (!target.host) return false
  // Git's scp syntax and hosted shorthands do not carry a URL scheme for the transport.
  if (/^git@/iu.test(target.spec)) return isDestinationAllowed(target.host, 22, resolveProcessLocalOnlyPolicy())
  if (/^(?:github|gitlab|bitbucket|gist):/iu.test(target.spec)) return isUrlDestinationAllowed(`https://${target.host}`)
  return isUrlDestinationAllowed(target.spec.replace(/^git\+/iu, ''))
}

const CDN_HOSTS: Record<NpmFileSource, string> = {
  jsdelivr: 'cdn.jsdelivr.net', unpkg: 'unpkg.com', npmmirror: 'registry.npmmirror.com',
}

/**
 * Apply host policy to each possible fallback for an npm file.
 * @param source - One of the fixed file origins used by plugin-detail.
 * @returns Whether a document or image read may try this CDN, including as a fallback.
 */
export function allowedNpmFileSource(source: NpmFileSource): boolean {
  return isUrlDestinationAllowed(`https://${CDN_HOSTS[source]}`)
}
