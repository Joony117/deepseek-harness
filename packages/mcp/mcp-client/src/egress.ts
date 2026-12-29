/** Check MCP destinations before credential access and dispatch. */
import { isDestinationAllowed, isUrlDestinationAllowed, resolveProcessLocalOnlyPolicy } from '@deepseek-ai/dsh-http-proxy'
import { McpLocalError } from './diagnostic.ts'

/**
 * Check a bare hostname or IP literal without assuming a port.
 * @param hostname - destination without a port.
 * @param env - process settings for this operation.
 * @returns whether a port-independent rule permits the host.
 */
export function isAllowedEgressHost(hostname: string, env: Readonly<NodeJS.ProcessEnv> = process.env): boolean {
  return isDestinationAllowed(hostname, undefined, resolveProcessLocalOnlyPolicy(env))
}

/**
 * Check an MCP destination before accessing credentials or constructing a transport.
 * @param url - a resolved server, SDK request or OAuth destination.
 * @returns a diagnostic without the potentially secret-bearing URL, or undefined when permitted.
 */
export function mcpEgressError(url: URL): McpLocalError | undefined {
  if (isUrlDestinationAllowed(url)) return undefined
  return new McpLocalError('Local-only mode blocked the MCP destination. Check DSH_EGRESS_ALLOW_HOSTS.', 'MCP_EGRESS_BLOCKED')
}

/**
 * Reject a forbidden destination at the point of use.
 * @param value - the URL about to receive a connection, request or browser navigation.
 * @returns the parsed URL after checking its host and effective port.
 * @throws McpLocalError when local-only mode denies the destination.
 */
export function checkedMcpUrl(value: string | URL): URL {
  const url = new URL(value)
  const failure = mcpEgressError(url)
  if (failure !== undefined) throw failure
  return url
}
