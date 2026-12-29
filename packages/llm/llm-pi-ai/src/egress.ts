/** HTTP endpoint validation before credential lookup or dispatch. */
import { isUrlDestinationAllowed, resolveProcessLocalOnlyPolicy } from '@deepseek-ai/dsh-http-proxy'

export { isLocalOnlyEnabled as isLocalOnlyMode } from '@deepseek-ai/dsh-http-proxy'

/**
 * In local-only mode require a credential-free HTTP(S) URL and a permitted destination.
 * @param url - Effective request URL, including any profile override.
 * @returns whether the request can proceed.
 */
export function isAllowedEgressUrl(url: string): boolean {
  const policy = resolveProcessLocalOnlyPolicy()
  if (!policy.enabled) return true
  const target = URL.parse(url)
  return target !== null && (target.protocol === 'http:' || target.protocol === 'https:')
    && !target.username && !target.password && isUrlDestinationAllowed(target, policy)
}
