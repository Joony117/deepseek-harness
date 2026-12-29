/** Exercise the real SDK's stdio and HTTP request paths with local fixtures only. */
import { once } from 'node:events'
import { createServer } from 'node:http'
import { isUrlDestinationAllowed } from '@deepseek-ai/dsh-http-proxy'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Config, McpClientHost } from '../src/index.ts'
import { isAllowedEgressHost } from '../src/egress.ts'
import { createTransport } from '../src/transport.ts'
import { oauthFetch } from '../src/oauth-credentials.ts'
import { probeServer } from '../src/probe.ts'
import { callback, oauthWorld, phase } from './oauth-fixture.ts'

const remote = Config({ serverName: 'remote', transport: 'streamable-http', url: 'https://remote.invalid/mcp' })

beforeEach(() => {
  vi.stubEnv('DSH_LOCAL_ONLY', undefined)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
})

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

it('matches loopback literals and exact host exceptions without matching address or domain prefixes', () => {
  const env = { DSH_EGRESS_ALLOW_HOSTS: 'allowed.test,Other.test\n[2001:db8::2]' }
  for (const host of ['localhost', 'a.localhost', '127.1.2.3', '::1', '[::1]', '::ffff:127.0.0.1',
    '[::ffff:7fff:ffff]', 'ALLOWED.test', 'other.test', '2001:db8::2']) {
    expect(isAllowedEgressHost(host, env), host).toBe(true)
  }
  for (const host of ['localhost.test', 'allowed.test.invalid', 'sub.other.test', '127.0.0.1.invalid', '127.0.0.256',
    '0.0.0.0', '::', '::ffff:128.0.0.1', '[::ffff:7eff:ffff]', '2001:db8::3']) {
    expect(isAllowedEgressHost(host, env), host).toBe(false)
  }
})

it.each([
  { rule: '*.example.com', url: 'https://sub.example.com', allowed: true },
  { rule: '*.example.com', url: 'https://example.com', allowed: false },
  { rule: 'api.example.com:443', url: 'https://api.example.com', allowed: true },
  { rule: 'api.example.com:8443', url: 'https://api.example.com', allowed: false },
  { rule: 'api.example.com:8443', url: 'https://api.example.com:8443', allowed: true },
])('checks the MCP endpoint $url against $rule', ({ rule, url, allowed }) => {
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', rule)
  expect(isUrlDestinationAllowed(url)).toBe(allowed)
  const open = () => createTransport(Config({ serverName: 'remote', transport: 'streamable-http', url }))
  if (allowed) expect(open()).toBeDefined()
  else expect(open).toThrow(expect.objectContaining({ code: 'MCP_EGRESS_BLOCKED' }))
})

it('stops direct transport creation, probing, and automatic reconnect before any HTTP request', async () => {
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'))
  expect(() => createTransport(remote)).toThrow(expect.objectContaining({ code: 'MCP_EGRESS_BLOCKED' }))
  const world = await oauthWorld(false)
  await expect(probeServer(world.ctx, remote)).resolves.toMatchObject({ ok: false, stage: 'connect', closeConfirmed: true })
  const host = new McpClientHost(world.ctx)
  const instance = host.mount(remote)
  try {
    expect((await instance.ready).current()).toMatchObject({ state: 'failed', reason: 'local-only' })
    expect(send).not.toHaveBeenCalled()
  } finally { await instance.dispose() }
})

it.each(['0', ' FaLSe ', ' OfF '])('honors an explicit remote opt-out %s', (mode) => {
  vi.stubEnv('DSH_LOCAL_ONLY', mode)
  expect(createTransport(remote)).toBeDefined()
})

it('handles redirects manually and rechecks an already constructed HTTP transport before each request', async () => {
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'REMOTE.invalid')
  const send = vi.fn(async (url: string | URL, init?: RequestInit) => {
    if (init?.method !== 'GET') return new Response(null, { status: 202 })
    if (new URL(url).pathname === '/mcp') return new Response(null, { status: 303, headers: { location: '/events' } })
    return new Response(null, { status: 405 })
  })
  const transport = createTransport(remote, send)
  const ping = { jsonrpc: '2.0', method: 'notifications/initialized' } as const
  try {
    await transport.start()
    await transport.send(ping)
    // A 202 for notifications/initialized triggers the SDK's separate SSE GET.
    await vi.waitFor(() => { expect(send).toHaveBeenCalledTimes(3) })
    expect(send).toHaveBeenNthCalledWith(1, expect.anything(), expect.objectContaining({ method: 'POST', redirect: 'manual' }))
    expect(send).toHaveBeenNthCalledWith(2, expect.anything(), expect.objectContaining({ method: 'GET', redirect: 'manual' }))
    expect(send).toHaveBeenNthCalledWith(3, new URL('https://remote.invalid/events'), expect.objectContaining({ method: 'GET', redirect: 'manual' }))
    vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
    send.mockClear()
    await expect(transport.send(ping)).rejects.toThrow('Local-only')
    expect(send).not.toHaveBeenCalled()
  } finally { await transport.close() }
})

const notification = { jsonrpc: '2.0', method: 'notifications/tools/list_changed' } as const

it.each([
  { mode: '1', status: 307 }, { mode: '0', status: 308 },
])('follows HTTP $status from /mcp to /mcp/ with local-only=$mode and preserves the POST', async ({ mode, status }) => {
  vi.stubEnv('DSH_LOCAL_ONLY', mode)
  const requests: unknown[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { body += chunk })
    request.on('end', () => {
      requests.push({ url: request.url, method: request.method, body, auth: request.headers.authorization })
      if (request.url === '/mcp') response.writeHead(status, { location: '/mcp/' }).end('redirect')
      else response.writeHead(202).end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing MCP port')
    const url = 'http://127.0.0.1:' + String(address.port) + '/mcp'
    const transport = createTransport(Config({ serverName: 'local', transport: 'streamable-http', url,
      headers: { authorization: 'Bearer fixture' } }))
    try {
      await transport.start()
      await transport.send(notification)
      const expected = { method: 'POST', body: JSON.stringify(notification), auth: 'Bearer fixture' }
      expect(requests).toEqual([{ ...expected, url: '/mcp' }, { ...expected, url: '/mcp/' }])
    } finally { await transport.close() }
  } finally { await server[Symbol.asyncDispose]() }
})

it.each(['1', '0'])('blocks even an allowlisted cross-origin redirect before dispatch with local-only=%s', async (mode) => {
  vi.stubEnv('DSH_LOCAL_ONLY', mode)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'remote.invalid, external.invalid')
  const redirect = new Response('moved', { status: 307, headers: { location: 'https://external.invalid/private' } })
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(redirect)
  const transport = createTransport(remote, send)
  try {
    await transport.start()
    const pending = transport.send(notification)
    await expect(pending).rejects.toMatchObject({ code: 'MCP_REDIRECT_BLOCKED' })
    await expect(pending).rejects.toThrow('Cross-origin')
    expect(send).toHaveBeenCalledOnce()
    expect(redirect.bodyUsed).toBe(true)
  } finally { await transport.close() }
})

it.each(['https://remote.invalid:8443/mcp/', 'http://remote.invalid/mcp/', 'https://user@remote.invalid/', 'https://['])(
  'rejects a changed origin or invalid Location %s when local-only mode is off', async (location) => {
    vi.stubEnv('DSH_LOCAL_ONLY', '0')
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 308, headers: { location } }))
    const transport = createTransport(remote, send)
    try {
      await transport.start()
      await expect(transport.send(notification)).rejects.toMatchObject({ code: 'MCP_REDIRECT_BLOCKED' })
      expect(send).toHaveBeenCalledOnce()
    } finally { await transport.close() }
  },
)

it.each([301, 302, 303])('rejects HTTP %s without dropping the MCP POST body', async (status) => {
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'remote.invalid')
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status, headers: { location: '/mcp/' } }))
  const transport = createTransport(remote, send)
  try {
    await transport.start()
    await expect(transport.send(notification)).rejects.toThrow('change the request method')
    expect(send).toHaveBeenCalledOnce()
  } finally { await transport.close() }
})

it('stops a redirect loop after five follow-up requests', async () => {
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'remote.invalid')
  const send = vi.fn(async () => new Response(null, { status: 308, headers: { location: '/mcp' } }))
  const transport = createTransport(remote, send)
  try {
    await transport.start()
    await expect(transport.send(notification)).rejects.toThrow('redirect limit')
    expect(send).toHaveBeenCalledTimes(6)
  } finally { await transport.close() }
})

it('rechecks the destination when an exception is withdrawn during a same-origin redirect', async () => {
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'remote.invalid:443')
  const send = vi.fn(async () => {
    vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'remote.invalid:8443')
    return new Response(null, { status: 307, headers: { location: '/mcp/' } })
  })
  const transport = createTransport(remote, send)
  try {
    await transport.start()
    await expect(transport.send(notification)).rejects.toMatchObject({ code: 'MCP_EGRESS_BLOCKED' })
    expect(send).toHaveBeenCalledOnce()
  } finally { await transport.close() }
})

it('blocks cloud OAuth discovery, registration and token requests before fetch', async () => {
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'))
  const request = oauthFetch(new AbortController().signal, 1000)
  for (const path of ['/.well-known/oauth-protected-resource', '/register', '/token']) {
    await expect(request('https://identity.invalid' + path)).rejects.toMatchObject({ code: 'MCP_EGRESS_BLOCKED' })
  }
  const world = await oauthWorld()
  const owner = world.owner({ ...world.config, url: 'https://remote.invalid/mcp' })
  await owner.start()
  expect((await phase(() => owner.current(), 'failed')).lastError).toContain('Local-only')
  expect(send).not.toHaveBeenCalled()
  expect(world.tokens()).toBe(0)
})

it('withholds a remote browser destination discovered from an allowed loopback server', async () => {
  const world = await oauthWorld()
  world.behavior.authorizationEndpoint = 'https://identity.invalid/authorize'
  const owner = world.owner()
  await owner.start()
  const failed = await phase(() => owner.current(), 'failed')
  expect(failed.lastError).toContain('Local-only')
  expect(failed.authorizationUrl).toBeUndefined()
  expect(world.tokens()).toBe(0)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'identity.invalid')
  await owner.start()
  const waiting = await phase(() => owner.current(), 'waiting-browser')
  expect(new URL(waiting.authorizationUrl!).hostname).toBe('identity.invalid')
  await owner.cancel(waiting.id)
})

it('never exchanges a loopback authorization code at a remote token endpoint from discovery', async () => {
  const world = await oauthWorld()
  world.behavior.tokenEndpoint = 'https://tokens.invalid/token'
  const local = globalThis.fetch
  const remoteSend = vi.fn<typeof fetch>().mockRejectedValue(new Error('unexpected remote request'))
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    const host = new URL(url instanceof Request ? url.url : url).hostname
    return host === '127.0.0.1' ? local(url, init) : remoteSend(url, init)
  })
  const owner = world.owner()
  await owner.start()
  expect(await callback(await phase(() => owner.current(), 'waiting-browser'))).toBe(200)
  expect((await phase(() => owner.current(), 'failed')).lastError).toContain('Local-only')
  expect(remoteSend).not.toHaveBeenCalled()
  expect(world.tokens()).toBe(0)
})

it('passes explicit credentials and policy to a real stdio process without handing it ambient keys', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'ambient')
  vi.stubEnv('GITHUB_TOKEN', 'ambient')
  vi.stubEnv('DSH_AUTH_TOKEN', 'ambient')
  vi.stubEnv('DSH_LOCAL_ONLY', '1')
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'allowed.test')
  const script = `
    const env = process.env
    const ok = env.OPENAI_API_KEY === undefined && env.GITHUB_TOKEN === undefined
      && env.DSH_AUTH_TOKEN === 'explicit' && env.DSH_LOCAL_ONLY === '1'
      && env.DSH_EGRESS_ALLOW_HOSTS === 'allowed.test' && Boolean(env.PATH)
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'fixture/env', params: { ok } }))
  `
  const transport = createTransport(Config({
    transport: 'stdio', serverName: 'env', command: process.execPath, args: ['-e', script],
    cwd: process.cwd(), env: { DSH_AUTH_TOKEN: 'explicit' },
  }))
  const received = Promise.withResolvers<unknown>()
  transport.onmessage = (message) => { received.resolve(message) }
  transport.onerror = (error) => { received.reject(error) }
  transport.onclose = () => { received.resolve(undefined) }
  try {
    await transport.start()
    expect(await received.promise).toMatchObject({ method: 'fixture/env', params: { ok: true } })
  } finally { await transport.close() }
})
