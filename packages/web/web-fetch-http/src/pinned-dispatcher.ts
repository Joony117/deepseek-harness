/**
 * Node-only transport for public HTTP(S) origins. Each fetch uses a single validated DNS result set.
 * @module @deepseek-ai/dsh-web-fetch-http/pinned-dispatcher
 */
import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { Agent, Pool, ProxyAgent, type buildConnector, type Dispatcher } from 'undici'
import { HttpProxyError, LocalOnlyEgressError, proxyRouteFor } from '@deepseek-ai/dsh-http-proxy'
import { WebError } from '@deepseek-ai/dsh-web'

const special = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) special.addSubnet(address, prefix, 'ipv4')

// Only allocated global unicast space. This also excludes mapped IPv4, local and multicast addresses.
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) special.addSubnet(address, prefix, 'ipv6')

function publicAddress({ address, family }: LookupAddress): boolean {
  if (isIP(address) !== family) return false
  if (family === 4) return !special.check(address, 'ipv4')
  return family === 6 && globalV6.check(address, 'ipv6') && !special.check(address, 'ipv6')
}

async function resolveHost(host: string, signal: AbortSignal): Promise<LookupAddress[]> {
  const family = isIP(host)
  if (family !== 0) return [{ address: host, family }]
  // getaddrinfo does not accept a signal. A late result must never resume dispatch.
  const aborted = Promise.withResolvers<never>()
  const abort = (): void => { aborted.reject(signal.reason) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([lookup(host, { all: true }), aborted.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** CONNECT to the numeric address while retaining the original HTTP Host and TLS server name. */
function pinnedTunnel(url: URL, proxy: string, address: string): Dispatcher {
  const defaultPort = url.protocol === 'https:' ? '443' : '80'
  const port = url.port || defaultPort
  const host = isIP(address) === 6 ? `[${address}]:${port}` : `${address}:${port}`
  // proxy-exempt: use the selected proxy, but never let it resolve the origin a second time.
  return new ProxyAgent({
    uri: proxy, proxyTunnel: true,
    factory(origin, settings) {
      const { connect } = settings as { connect: buildConnector.connector }
      return new Pool(origin, {
        ...settings as Pool.Options,
        connect(options, callback) {
          connect({ ...options, host, port }, callback)
        },
      })
    },
  })
}

/**
 * Select the proxy route before DNS. Direct sockets may try any validated address, proxy tunnels use the first.
 * @param url - validated HTTP(S) URL without credentials.
 * @param signal - deadline shared with the request and body reader.
 * @returns a caller-owned dispatcher for this origin and its same-origin redirects.
 * @throws WebError when a profile restriction or any non-public answer blocks the origin.
 */
export async function createPublicDispatcher(url: URL, signal: AbortSignal): Promise<Dispatcher> {
  signal.throwIfAborted()
  let route
  try {
    route = proxyRouteFor(url)
  } catch (error) {
    if (error instanceof HttpProxyError || error instanceof LocalOnlyEgressError) {
      throw new WebError(error.message, 'WEB_BLOCKED_URL', { cause: error })
    }
    throw error
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const addresses = await resolveHost(host, signal)
  signal.throwIfAborted()
  const pin = addresses[0]
  if (pin === undefined || !addresses.every(publicAddress)) {
    throw new WebError(`public addresses required for ${host}`, 'WEB_BLOCKED_URL')
  }
  if (route.proxied) return pinnedTunnel(url, route.proxy, pin.address)
  const pinnedLookup: LookupFunction = (_host, options, done) => {
    if (options.all) {
      done(null, addresses)
      return
    }
    const selected = addresses.find(entry => entry.family === options.family) ?? pin
    done(null, selected.address, selected.family)
  }
  // proxy-exempt: proxyRouteFor selected direct access and this request owns its DNS pin.
  return new Agent({ connect: { lookup: pinnedLookup } })
}
