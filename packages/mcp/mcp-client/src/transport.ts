/**
 * Transport factory: creates the appropriate MCP transport based on the
 * plugin's resolved config. Stdio spawns a child process (with credential
 * scrubbing); Streamable HTTP connects to a URL.
 *
 * @module
 */

import type { AuthProvider, FetchLike, Transport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { McpLocalError } from './diagnostic.ts'
import { checkedMcpUrl } from './egress.ts'
import type { Config } from './index.ts'

/**
 * The subprocess seam's scrubbed parent env (credential-shaped and stale
 * `DSH_*` names dropped), plus the spec's explicit env. The MCP SDK owns the
 * actual spawn, so this transport shares the scrub definition rather than the
 * spawn path.
 */
function buildChildEnv(extra: Record<string, string>): Record<string, string> {
  return { ...scrubbedParentEnv(), ...extra }
}

const MAX_REDIRECTS = 5

/** The SDK sends JSON strings. Never rewrite an MCP POST or session DELETE to a GET. */
async function fetchMcpResource(url: string | URL, init: RequestInit | undefined, send: FetchLike): Promise<Response> {
  let current = checkedMcpUrl(url)
  const method = init?.method?.toUpperCase() ?? 'GET'
  for (let hops = 0; ; hops++) {
    const response = await send(current, { ...init, redirect: 'manual' })
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    await response.body?.cancel()
    if (hops >= MAX_REDIRECTS) {
      throw new McpLocalError('MCP redirect limit exceeded. Configure the final endpoint.', 'MCP_REDIRECT_BLOCKED')
    }
    const location = response.headers.get('location')
    const next = location && URL.parse(location, current)
    if (!next || !['http:', 'https:'].includes(next.protocol) || next.username || next.password) {
      throw new McpLocalError('MCP redirect has an invalid destination.', 'MCP_REDIRECT_BLOCKED')
    }
    if (next.origin !== current.origin) {
      throw new McpLocalError('Cross-origin MCP redirect blocked. Configure the final endpoint.', 'MCP_REDIRECT_BLOCKED')
    }
    if (((response.status === 301 || response.status === 302) && method === 'POST')
      || (response.status === 303 && method !== 'GET' && method !== 'HEAD')) {
      throw new McpLocalError('MCP redirect would change the request method. Use HTTP 307 or 308.', 'MCP_REDIRECT_BLOCKED')
    }
    current = checkedMcpUrl(next)
  }
}

/**
 * Create an MCP transport from the resolved plugin config.
 *
 * @param config - Resolved plugin config discriminated on `transport`.
 * @param fetch - optional OAuth request wrapper that binds each request to the active grant.
 * @param authProvider - optional passive OAuth token and refresh callbacks.
 * @returns an unstarted MCP transport (stdio or Streamable HTTP).
 */
export function createTransport(config: Config, fetch?: FetchLike, authProvider?: AuthProvider): Transport {
  switch (config.transport) {
    case 'stdio':
      return new StdioClientTransport({
        command: config.command,
        args: config.args,
        env: buildChildEnv(config.env),
        cwd: config.cwd,
      })
    case 'streamable-http':
      return new StreamableHTTPClientTransport(
        checkedMcpUrl(config.url),
        {
          requestInit: { headers: config.headers },
          // The SDK also uses this callback for the event stream and session teardown.
          fetch: (url, init) => fetchMcpResource(url, init, fetch ?? globalThis.fetch),
          ...authProvider === undefined ? {} : { authProvider, onInsufficientScope: 'throw' },
        },
      )
  }
}
