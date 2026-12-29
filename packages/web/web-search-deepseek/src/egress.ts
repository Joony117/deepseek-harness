/** Admission for the credential-bearing DeepSeek search request. */
import { isUrlDestinationAllowed } from '@deepseek-ai/dsh-http-proxy'

/**
 * Check the search URL before credential lookup and again before dispatch.
 * @param endpoint - resolved Messages endpoint.
 * @returns whether the endpoint uses HTTP(S), has no embedded credentials and passes the process egress policy.
 */
export function dispatchable(endpoint: string): boolean {
  const url = URL.parse(endpoint)
  return url !== null && (url.protocol === 'https:' || url.protocol === 'http:')
    && url.username === '' && url.password === '' && isUrlDestinationAllowed(url)
}
