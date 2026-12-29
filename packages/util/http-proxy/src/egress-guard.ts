/**
 * Profile-owned checks for outbound TCP sockets and HTTP origins. A loopback proxy
 * is a separate destination from the origin it forwards to.
 * @module @deepseek-ai/dsh-http-proxy/egress-guard
 */
import { lookup } from 'node:dns'
import { Agent as HttpAgent, type ClientRequest, type RequestOptions } from 'node:http'
import { isIP, Socket, type LookupFunction, type TcpSocketConnectOpts } from 'node:net'
import { homedir } from 'node:os'
import { win32 } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from 'undici'
import { isLoopbackHost, splitHostPort, type EnvLookup } from './policy.ts'

/** A TCP destination or HTTP origin denied by a profile's local-only policy. */
export class LocalOnlyEgressError extends HarnessError {
  constructor(host: string, port?: number) {
    const destination = port === undefined ? host : `${host}:${port}`
    super(`Local-only egress blocked ${destination}. Set DSH_EGRESS_ALLOW_HOSTS=${host} to allow this host or DSH_LOCAL_ONLY=0 to disable the guard.`,
      'LOCAL_ONLY_EGRESS_BLOCKED')
  }
}

/** Local-only mode and explicit destination exceptions from one launch snapshot. */
export interface LocalOnlyPolicy {
  /** When false, this guard imposes no restrictions. */
  readonly enabled: boolean
  /** Exact hostnames, IP literals or wildcard subdomains, optionally restricted to a port. */
  readonly allowHosts: readonly string[]
}

interface Guard {
  readonly policy: LocalOnlyPolicy
  readonly report: ((message: string) => void) | undefined
}

const DEFAULT_POLICY: LocalOnlyPolicy = { enabled: true, allowHosts: [] }

/**
 * Read the local-only switch and host exceptions without consulting ambient process state.
 * @param env - the profile's launch environment.
 * @returns a local-only policy unless the switch explicitly opts out.
 */
export function resolveLocalOnlyPolicy(env: EnvLookup): LocalOnlyPolicy {
  const mode = env.get('DSH_LOCAL_ONLY')?.value.trim().toLowerCase()
  const allowHosts = env.get('DSH_EGRESS_ALLOW_HOSTS')?.value.split(/[,\s]+/).filter(Boolean) ?? []
  return { enabled: mode !== '0' && mode !== 'false' && mode !== 'off', allowHosts }
}

/**
 * Read the local-only policy from a plain environment record such as `process.env`.
 * @param env - environment mapping to inspect; defaults to `process.env`.
 * @returns a local-only policy unless `DSH_LOCAL_ONLY` explicitly opts out.
 */
export function resolveProcessLocalOnlyPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): LocalOnlyPolicy {
  return resolveLocalOnlyPolicy({
    get: (name) => {
      const value = env[name]
      return value === undefined ? undefined : { value }
    },
  })
}

/**
 * Report whether local-only mode is active for a plain environment record.
 * @param env - environment mapping to inspect; defaults to `process.env`.
 * @returns true unless `DSH_LOCAL_ONLY` is trimmed, case-insensitive `0`, `false`, or `off`.
 */
export function isLocalOnlyEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return resolveProcessLocalOnlyPolicy(env).enabled
}

/** Parsed allowlist rule from `DSH_EGRESS_ALLOW_HOSTS`. */
export interface AllowHostEntry {
  /** Lowercased exact hostname, IP literal, or `*.domain` wildcard pattern without brackets. */
  readonly host: string
  /** Optional numeric port restriction. */
  readonly port?: string
}

/**
 * Parse `DSH_EGRESS_ALLOW_HOSTS` entries using the guard's canonical host/port matcher.
 * @param env - environment mapping to inspect; defaults to `process.env`.
 * @returns normalized allowlist entries.
 */
export function parseAllowHostEntries(
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly AllowHostEntry[] {
  const entries: AllowHostEntry[] = []
  for (const raw of resolveProcessLocalOnlyPolicy(env).allowHosts) {
    const parsed = splitHostPort(raw)
    const host = normalizeHost(parsed.host)
    if (host === '') continue
    entries.push(parsed.port === undefined ? { host } : { host, port: parsed.port })
  }
  return entries
}

const LOOPBACK_PROXY_BYPASS_RULES = ['<-loopback>', '127.0.0.0/8', 'localhost', '*.localhost', '[::1]'] as const
const LOOPBACK_HOST_RESOLVER_EXCLUDES = ['localhost', '*.localhost', '127.0.0.1', '::1'] as const

/**
 * Format Chromium/Electron `proxyBypassRules` for local-only sinkhole proxying.
 * Starts with `<-loopback>` to disable Chromium's implicit link-local bypass (`169.254.*`, `fe80::`),
 * then re-allows only true loopback plus explicit `DSH_EGRESS_ALLOW_HOSTS` entries.
 * Never emits `<local>`, which bypasses arbitrary single-label LAN hostnames in Chromium.
 * @param policy - resolved local-only policy whose allowlist entries are appended safely.
 * @returns semicolon-delimited proxy bypass rule string.
 */
export function localOnlyProxyBypassRules(policy: LocalOnlyPolicy): string {
  const bypass: string[] = [...LOOPBACK_PROXY_BYPASS_RULES]
  const parsed = parseAllowHostEntries({
    DSH_LOCAL_ONLY: policy.enabled ? '1' : '0',
    DSH_EGRESS_ALLOW_HOSTS: policy.allowHosts.join(','),
  })
  for (const entry of parsed) {
    const { host, port } = entry
    if (host === '' || host === '*' || /[;,\s<>]/.test(host)) continue
    const isWildcard = host.startsWith('*.')
    const bare = isWildcard ? host.slice(2) : host
    if (bare === '' || bare.includes('*')) continue
    const formattedHost = bare.includes(':') && !isWildcard ? `[${bare}]` : host
    if (port !== undefined && !/^\d+$/.test(port)) continue
    const formatted = port === undefined ? formattedHost : `${formattedHost}:${port}`
    if (!bypass.includes(formatted)) bypass.push(formatted)
  }
  return bypass.join(';')
}

/**
 * Build Chromium `--host-resolver-rules` to block all non-loopback, non-allowlisted DNS lookups
 * (including `<link rel="dns-prefetch">` and Windows `wpad` auto-detection) under local-only mode.
 * @param policy - resolved local-only policy whose allowlist hosts are added as `EXCLUDE` rules.
 * @returns Chromium host-resolver-rules string (`MAP * ~NOTFOUND, EXCLUDE ...`).
 */
export function localOnlyHostResolverRules(policy: LocalOnlyPolicy): string {
  const excludes: string[] = [...LOOPBACK_HOST_RESOLVER_EXCLUDES]
  const parsed = parseAllowHostEntries({
    DSH_LOCAL_ONLY: policy.enabled ? '1' : '0',
    DSH_EGRESS_ALLOW_HOSTS: policy.allowHosts.join(','),
  })
  for (const entry of parsed) {
    const { host } = entry
    if (host === '' || host === '*' || /[;,\s<>]/.test(host)) continue
    const isWildcard = host.startsWith('*.')
    const bare = isWildcard ? host.slice(2) : host
    if (bare === '' || bare.includes('*')) continue
    if (!excludes.includes(host)) excludes.push(host)
  }
  return ['MAP * ~NOTFOUND', ...excludes.map(host => `EXCLUDE ${host}`)].join(', ')
}

/**
 * Check whether an IPC pipe or Unix domain socket path stays strictly on the local machine.
 * On Windows, only `\\.\pipe\...` and `\\?\pipe\...` are local; remote UNC pipes (`\\host\pipe\...`)
 * and forward-slash forms (`//host/pipe/...`) are rejected because Windows resolves them over SMB.
 * @param pipePath - socket or named-pipe path passed to `net.connect` or `http.request({ socketPath })`.
 * @param platform - target OS platform; defaults to `process.platform`.
 * @returns true when the path cannot initiate a remote SMB or network connection.
 */
export function isLocalPipePath(pipePath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (pipePath === '') return false
  if (platform === 'win32') {
    if (pipePath.includes('/')) return false
    const match = /^\\\\[.?]\\pipe\\(.+)$/i.exec(pipePath)
    if (match?.[1] === undefined) return false
    const segments = match[1].split('\\')
    return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..')
  }
  if (pipePath.startsWith('\\\\') || pipePath.startsWith('//')) return false
  return true
}

function isAllowedUncHost(host: string | undefined, policy: LocalOnlyPolicy): boolean {
  if (!host) return false
  const normalized = normalizeHost(host)
  if (/^wsl(?:\.localhost|\$)$/i.test(normalized)) return true
  if (normalized === 'localhost' || isLoopbackAddress(normalized)) return true
  return policy.allowHosts.some(raw => matchesHost(raw, normalized, undefined))
}

/**
 * Check whether a Windows filesystem path stays strictly on local storage or explicitly permitted hosts.
 * Uses a strict allowlist for Windows device prefixes (`\\.\` and `\\?\`) and blocks NT Object Manager
 * `\??\` paths so aliases such as `\??\UNC\...`, `\\?\GLOBALROOT\Device\Mup\...`, `\\?\Global\UNC\...`,
 * `\\.\UNC\...`, and `..` traversals cannot reach remote SMB shares before filesystem syscalls run.
 * @param filePath - candidate path (relative, drive-rooted, UNC, or Windows device path).
 * @param envOrPolicy - plain environment record (defaults to `process.env`) or resolved {@link LocalOnlyPolicy}.
 * @param platform - filesystem platform; defaults to `process.platform`.
 * @returns true when the path cannot initiate a disallowed remote share lookup.
 */
export function isLocalPathAllowed(
  filePath: string,
  envOrPolicy: Readonly<Record<string, string | undefined>> | LocalOnlyPolicy = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return true
  const policy = isLocalOnlyPolicyValue(envOrPolicy)
    ? envOrPolicy
    : resolveProcessLocalOnlyPolicy(envOrPolicy)
  if (!policy.enabled) return true
  if (/^[\\/]\?\?(?:[\\/]|$)/u.test(filePath)) return false
  if (!/^[\\/]{2}/u.test(filePath)) return true
  const rest = filePath.slice(2)
  if (rest === '' || /^[\\/]/u.test(rest)) return false
  const segments = rest.split(/[\\/]+/u)
  const prefix = segments[0]
  if (prefix === '.' || prefix === '?') {
    if (filePath.includes('/')) return false
    const tail = segments.slice(1)
    if (tail.length === 0) return false
    if (tail.some(segment => segment === '..')) return false
    const target = tail[0]
    if (target === undefined) return false
    if (/^[A-Za-z]:$/u.test(target)) return true
    if (/^Volume\{[0-9a-fA-F-]+\}$/u.test(target)) return true
    if (target.toLowerCase() === 'nul' && tail.length === 1) return true
    if (target.toLowerCase() === 'pipe') return isLocalPipePath(filePath, 'win32')
    if (target.toLowerCase() === 'unc') return isAllowedUncHost(tail[1], policy)
    return false
  }
  return isAllowedUncHost(prefix, policy)
}

/**
 * Validate both a candidate path and its resolved form against an optional working directory.
 * @param filePath - candidate path (relative, tilde-prefixed, drive-rooted, UNC, or device path).
 * @param cwd - optional base working directory that a relative or drive-rooted path can inherit a share from.
 * @param envOrPolicy - plain environment record (defaults to `process.env`) or resolved {@link LocalOnlyPolicy}.
 * @param platform - filesystem platform; defaults to `process.platform`.
 * @returns true when neither the raw path, its base, nor its resolved spelling reaches a disallowed remote share.
 */
export function isLocalPathWithBaseAllowed(
  filePath: string,
  cwd?: string,
  envOrPolicy: Readonly<Record<string, string | undefined>> | LocalOnlyPolicy = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return true
  if (!isLocalPathAllowed(filePath, envOrPolicy, platform)) return false
  if (cwd === undefined) return true
  if (!isLocalPathAllowed(cwd, envOrPolicy, platform)) return false
  const resolved = /^~(?:[\\/]|$)/u.test(filePath) ? homedir() : win32.resolve(cwd, filePath)
  return resolved === filePath || isLocalPathAllowed(resolved, envOrPolicy, platform)
}

function stripIpv6Zone(host: string): string {
  const percent = host.indexOf('%')
  if (percent === -1) return host
  const zone = host.slice(percent + 1)
  return isIP(host) === 6 && /^[0-9a-z_-]{1,15}$/i.test(zone) ? host.slice(0, percent) : host
}

function normalizeHost(host: string): string {
  const stripped = host.toLowerCase().replace(/\.$/, '').replace(/^\[(.*)\]$/, '$1')
  const plain = stripIpv6Zone(stripped)
  if (isIP(plain) !== 6) return plain
  return URL.parse(`http://[${plain}]/`)?.hostname.slice(1, -1) ?? plain
}

/**
 * Recognize only loopback IP literals, including mapped IPv4 addresses.
 * @param ip - a bare or bracketed IP address.
 * @returns whether the address belongs to 127/8 or is IPv6 loopback.
 */
export function isLoopbackAddress(ip: string): boolean {
  const host = normalizeHost(ip)
  return !host.includes('%') && isIP(host) !== 0 && host !== '::' && host !== '0.0.0.0' && isLoopbackHost(host)
}

function localName(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost')
}

function matchesHost(raw: string, host: string, port: number | undefined): boolean {
  const entry = splitHostPort(raw)
  if (entry.port !== undefined && (port === undefined || entry.port !== String(port))) return false
  const pattern = normalizeHost(entry.host)
  if (pattern.startsWith('*.')) {
    return pattern.length > 2
      && !host.startsWith('.')
      && host.length > pattern.length - 1
      && host.endsWith(pattern.slice(1))
      && isIP(host) === 0
  }
  return pattern !== '' && host === pattern
}

/**
 * Check a host before DNS. Only explicit hostname exceptions can reach non-loopback DNS answers.
 * @param host - a hostname or IP literal.
 * @param port - the destination port, required to satisfy a port-specific exception.
 * @param policy - defaults to the installed policy, or loopback only outside a profile.
 * @returns whether a connection may proceed to resolution.
 */
export function isDestinationAllowed(
  host: string,
  port?: number,
  policy: LocalOnlyPolicy = guards.at(-1)?.policy ?? DEFAULT_POLICY,
): boolean {
  if (!policy.enabled) return true
  if (port === undefined && (host.startsWith('/') || host.startsWith('\0') || /^\\\\[.?]\\pipe\\/i.test(host))) return true
  const normalized = normalizeHost(host)
  return localName(normalized) || isLoopbackAddress(normalized)
    || policy.allowHosts.some(raw => matchesHost(raw, normalized, port))
}

function defaultPortForProtocol(protocol: string): number | undefined {
  switch (protocol) {
    case 'http:':
    case 'ws:':
      return 80
    case 'https:':
    case 'wss:':
      return 443
    case 'ssh:':
      return 22
    case 'git:':
      return 9418
    default:
      return undefined
  }
}

function isLocalOnlyPolicyValue(
  value: Readonly<Record<string, string | undefined>> | LocalOnlyPolicy,
): value is LocalOnlyPolicy {
  return typeof value.enabled === 'boolean' && Array.isArray(value.allowHosts)
}

/**
 * Check whether a URL's destination host and effective port are permitted under local-only mode.
 * Resolves standard protocol default ports (`http:`/`ws:` -> 80, `https:`/`wss:` -> 443, `ssh:` -> 22,
 * `git:` -> 9418) so port-pinned allowlist entries (`host:port`) match identically across all packages.
 * @param input - URL object or string to validate.
 * @param envOrPolicy - plain environment record (defaults to `process.env`) or a resolved {@link LocalOnlyPolicy}.
 * @returns true when the URL's destination is permitted; false for unparseable URLs when local-only is active.
 */
export function isUrlDestinationAllowed(
  input: URL | string,
  envOrPolicy: Readonly<Record<string, string | undefined>> | LocalOnlyPolicy = process.env,
): boolean {
  const policy = isLocalOnlyPolicyValue(envOrPolicy)
    ? envOrPolicy
    : resolveProcessLocalOnlyPolicy(envOrPolicy)
  if (!policy.enabled) return true
  const parsed = input instanceof URL ? input : URL.parse(input)
  if (parsed === null || parsed.hostname === '') return false
  const explicitPort = parsed.port === '' ? undefined : Number(parsed.port)
  const port = explicitPort ?? defaultPortForProtocol(parsed.protocol)
  return isDestinationAllowed(parsed.hostname, port, policy)
}

function denied(guard: Guard, host: string, port?: number): LocalOnlyEgressError {
  const error = new LocalOnlyEgressError(host, port)
  guard.report?.(error.message)
  return error
}

/**
 * Check the original origin before any proxy or pooled connection is selected.
 * @param url - the request URL, including any non-default port.
 * @throws LocalOnlyEgressError when an installed guard denies the destination.
 */
export function checkOrigin(url: URL): void {
  const guard = guards.at(-1)
  if (!guard?.policy.enabled) return
  const defaultPort = url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80
  const port = Number(url.port || defaultPort)
  if (!isDestinationAllowed(url.hostname, port, guard.policy)) throw denied(guard, url.hostname, port)
}

function forwardedTarget(method: string, path: string): URL | undefined {
  if (method === 'CONNECT') return new URL(`https://${path}`)
  if (/^https?:\/\//i.test(path)) return new URL(path)
  return undefined
}

/**
 * Check every dispatch, including a request reusing a connection opened before installation.
 * @param dispatch - the dispatcher that owns the connection pools.
 * @returns a dispatch function governed by the currently installed policy.
 */
export const guardOrigin: Dispatcher.DispatcherComposeInterceptor = dispatch => (options, handler) => {
  if (guards.at(-1)?.policy.enabled) {
    if (options.origin !== undefined) checkOrigin(new URL(options.origin))
    const target = forwardedTarget(options.method, options.path)
    if (target) checkOrigin(target)
  }
  return dispatch(options, handler)
}

function loopbackLookup(guard: Guard, port: number, resolve: LookupFunction): LookupFunction {
  return (host, options, callback) => {
    resolve(host, options, (error, addresses, family) => {
      if (!error) {
        const results = typeof addresses === 'string' ? [addresses] : addresses.map(result => result.address)
        const remote = results.find(address => !isLoopbackAddress(address))
        if (remote !== undefined) {
          callback(denied(guard, remote, port), '')
          return
        }
      }
      callback(error, addresses, family)
    })
  }
}

type SocketOptions = Omit<TcpSocketConnectOpts, 'port'> & { port: number | string }

function extractPipePath(first: unknown): string | undefined {
  if (typeof first === 'string' && !(Number(first) >= 0)) return first
  if (typeof first === 'object' && first !== null && 'path' in first && typeof first.path === 'string' && first.path !== '') {
    return first.path
  }
  return undefined
}

/** Node itself passes [options, callback] to Socket.connect from net.connect. */
function guardConnect(connect: Socket['connect']): Socket['connect'] {
  return function (this: Socket, ...args: unknown[]): Socket {
    const forward = (params: unknown[]): Socket => {
      Reflect.apply(connect, this, params)
      return this
    }
    const guard = guards.at(-1)
    if (!guard?.policy.enabled) return forward(args)
    const params: unknown[] = Array.isArray(args[0]) ? args[0] : args
    const [first, second] = params
    const pipePath = extractPipePath(first)
    if (pipePath !== undefined) {
      if (!isLocalPipePath(pipePath)) return this.destroy(denied(guard, pipePath))
      return forward(args)
    }
    const positionalHost = typeof second === 'string' ? second : 'localhost'
    const options: SocketOptions = typeof first === 'object' && first !== null
      ? { ...first as SocketOptions }
      : { port: Number(first), host: positionalHost }
    const host = options.host || 'localhost'
    const port = Number(options.port)
    if (!isDestinationAllowed(host, port, guard.policy)) return this.destroy(denied(guard, host, port))
    if (isIP(host) === 0 && (localName(normalizeHost(host)) || isLoopbackAddress(host))) {
      // Check all candidates before Node's dual-stack connection attempts, including custom resolvers.
      options.lookup = loopbackLookup(guard, port, options.lookup ?? lookup)
    }
    const callback = params.at(-1)
    return forward(typeof callback === 'function' ? [options, callback] : [options])
  }
}

// Node's HTTP and HTTPS agents share this method. Check before the agent can reuse a
// socket or forward through its own proxyEnv, where TCP would only see the proxy.
type AddRequest = (this: HttpAgent, request: ClientRequest, options: RequestOptions) => void

type HttpCheck = (url: URL) => void
const httpChecks = new Set<HttpCheck>()
let restoreHttp: (() => void) | undefined

function guardHttp(addRequest: AddRequest): AddRequest {
  return function (request, options) {
    const activeGuard = guards.at(-1)
    if (options.socketPath) {
      if (activeGuard?.policy.enabled && !isLocalPipePath(options.socketPath)) {
        const pending = request as ClientRequest & { onSocket(socket: null, failure: unknown): void }
        pending.onSocket(null, denied(activeGuard, options.socketPath))
        return
      }
      addRequest.call(this, request, options)
      return
    }
    const onlyDisabledLocalGuard = httpChecks.size === 1 && httpChecks.has(checkOrigin) && !activeGuard?.policy.enabled
    if (!onlyDisabledLocalGuard && httpChecks.size > 0) {
      try {
        const target = forwardedTarget(request.method, request.path)
        const defaultPort = request.protocol === 'https:' ? 443 : 80
        const port = Number(options.port || defaultPort)
        const rawHost = stripIpv6Zone(request.host)
        const host = isIP(rawHost) === 6 ? `[${rawHost}]` : rawHost
        const origin = new URL(`${request.protocol}//${host}:${port}`)
        for (const check of httpChecks) {
          check(origin)
          if (target && target.origin !== origin.origin) check(target)
        }
      } catch (error) {
        // Agent failures use the second argument of onSocket, absent from the Node 22 typings.
        const pending = request as ClientRequest & { onSocket(socket: null, failure: unknown): void }
        pending.onSocket(null, error)
        return
      }
    }
    addRequest.call(this, request, options)
  }
}

/**
 * Validate native HTTP targets before a pooled socket or a proxy can carry a request.
 * @param check - a policy check that throws on rejection.
 * @returns a disposer for this check only.
 */
export function installHttpCheck(check: HttpCheck): () => void {
  if (httpChecks.size === 0) {
    const agents = HttpAgent.prototype as HttpAgent & { addRequest: AddRequest }
    const addRequest = agents.addRequest
    const guarded = guardHttp(addRequest)
    agents.addRequest = guarded
    restoreHttp = () => {
      if (agents.addRequest === guarded) agents.addRequest = addRequest
    }
  }
  httpChecks.add(check)
  return () => {
    if (httpChecks.delete(check) && httpChecks.size === 0) {
      restoreHttp?.()
      restoreHttp = undefined
    }
  }
}

// One set of hooks serves the stack. Removing an older scope cannot restore it over a newer one.
const guards: Guard[] = []
let removeHooks: (() => void) | undefined

/**
 * Enforce one profile's TCP and HTTP policy until its disposer runs.
 * @param policy - the local-only switch and exceptions to install.
 * @param report - optional diagnostic sink for denied requests.
 * @returns an idempotent disposer restoring the previous scope and, on last release, the hooks.
 */
export function installLocalOnlyGuard(policy: LocalOnlyPolicy, report?: (message: string) => void): () => void {
  if (guards.length === 0) {
    const sockets: { connect: Socket['connect'] } = Socket.prototype
    const connect = sockets.connect
    const guarded = guardConnect(connect)
    const previous = getGlobalDispatcher()
    const dispatcher = previous.compose(guardOrigin)
    setGlobalDispatcher(dispatcher)
    sockets.connect = guarded
    const releaseHttp = installHttpCheck(checkOrigin)
    removeHooks = () => {
      releaseHttp()
      if (sockets.connect === guarded) sockets.connect = connect
      if (getGlobalDispatcher() === dispatcher) setGlobalDispatcher(previous)
    }
  }
  const scope = { policy, report }
  guards.push(scope)
  return () => {
    const index = guards.indexOf(scope)
    if (index < 0) return
    guards.splice(index, 1)
    if (guards.length === 0) {
      removeHooks?.()
      removeHooks = undefined
    }
  }
}

/**
 * Install the launch snapshot's local-only policy independently of proxy routing.
 * @param env - the profile's launch environment.
 * @param report - optional diagnostic sink for denied requests.
 * @returns an idempotent disposer.
 */
export function installLocalOnlyFromEnvironment(env: EnvLookup, report?: (message: string) => void): () => void {
  return installLocalOnlyGuard(resolveLocalOnlyPolicy(env), report)
}
