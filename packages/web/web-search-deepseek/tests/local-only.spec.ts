/** Endpoint selection and direct dispatch under the process local-only settings. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { isUrlDestinationAllowed } from '@deepseek-ai/dsh-http-proxy'
import WebRuntime, { WebError } from '@deepseek-ai/dsh-web'
import DeepSeekAuth from '@deepseek-ai/dsh-deepseek-auth'
import * as plugin from '../src/index.ts'
import { DeepSeekSearchProvider, DEEPSEEK_DEFAULT_BASE_URL } from '../src/provider.ts'

const options = { apiKey: 'fixture', baseURL: DEEPSEEK_DEFAULT_BASE_URL, model: 'm', apiVersion: '2023-06-01', maxTokens: 16, maxUses: 1 }

beforeEach(() => {
  vi.stubEnv('DSH_LOCAL_ONLY', undefined)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ content: [{ type: 'web_search_tool_result', content: [] }] })))
})

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

it.each([undefined, '', 'yes', '1', 'disabled'])('blocks external search before credential resolution, logging or fetch with mode %s', async (mode) => {
  vi.stubEnv('DSH_LOCAL_ONLY', mode)
  const authorize = vi.fn(async () => undefined)
  const recordRequest = vi.fn()
  const provider = new DeepSeekSearchProvider(() => ({ ...options, authorize, recordRequest }))
  expect(provider.available()).toBe(false)
  const search = provider.search({ query: 'private' })
  await expect(search).rejects.toBeInstanceOf(WebError)
  await expect(search).rejects.toMatchObject({ code: 'WEB_PROVIDER_UNAVAILABLE' })
  expect(authorize).not.toHaveBeenCalled()
  expect(recordRequest).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it.each(['localhost', 'mcp.localhost', '127.0.0.1', '127.255.2.3', '[::1]', '[::ffff:127.0.0.2]'])(
  'permits loopback %s', async (host) => {
    const provider = new DeepSeekSearchProvider(() => ({ ...options, baseURL: `http://${host}:8321/v1` }))
    expect(provider.available()).toBe(true)
    await expect(provider.search({ query: 'test' })).resolves.toMatchObject({ sources: [] })
    expect(fetch).toHaveBeenCalledOnce()
  },
)

it.each(['0', ' FaLsE ', ' OFF '])('allows external requests after an explicit opt-out %s', async (mode) => {
  vi.stubEnv('DSH_LOCAL_ONLY', mode)
  const provider = new DeepSeekSearchProvider(() => options)
  expect(provider.available()).toBe(true)
  await provider.search({ query: 'test' })
  expect(fetch).toHaveBeenCalledOnce()
})

it.each([
  { rule: '*.example.com', url: 'https://sub.example.com', allowed: true },
  { rule: '*.example.com', url: 'https://example.com', allowed: false },
  { rule: 'api.example.com:443', url: 'https://api.example.com', allowed: true },
  { rule: 'api.example.com:8443', url: 'https://api.example.com', allowed: false },
  { rule: 'api.example.com:8443', url: 'https://api.example.com:8443', allowed: true },
])('checks the search endpoint $url against $rule', async ({ rule, url, allowed }) => {
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', rule)
  expect(isUrlDestinationAllowed(url)).toBe(allowed)
  const provider = new DeepSeekSearchProvider(() => ({ ...options, baseURL: url }))
  expect(provider.available()).toBe(allowed)
  const search = provider.search({ query: 'test' })
  if (allowed) await expect(search).resolves.toMatchObject({ sources: [] })
  else await expect(search).rejects.toMatchObject({ code: 'WEB_PROVIDER_UNAVAILABLE' })
  expect(fetch).toHaveBeenCalledTimes(allowed ? 1 : 0)
})

it('checks exact host exceptions and rechecks after asynchronous authorization', async () => {
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'unused.test, other.test\nAPI.DEEPSEEK.COM')
  const provider = new DeepSeekSearchProvider(() => options)
  expect(provider.available()).toBe(true)
  await provider.search({ query: 'test' })
  for (const host of ['api.deepseek.com.invalid', 'sub.api.deepseek.com', '127.0.0.1.invalid', 'localhost.invalid', '[::ffff:128.0.0.1]']) {
    expect(new DeepSeekSearchProvider(() => ({ ...options, baseURL: 'https://' + host })).available()).toBe(false)
  }
  const recordRequest = vi.fn()
  const revoking = new DeepSeekSearchProvider(() => ({
    ...options, recordRequest, authorize: async () => { vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined); return undefined },
  }))
  await expect(revoking.search({ query: 'private' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_UNAVAILABLE' })
  expect(recordRequest).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledOnce()
})

it('reports a blocked pinned plugin through the web service without sending the query', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProvider: 'deepseek-official' })
    await ctx.plugin(DeepSeekAuth)
    await ctx.plugin(plugin, { apiKey: 'fixture', baseURL: options.baseURL })
    await expect(ctx.web.search({ query: 'private' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE' })
    expect(fetch).not.toHaveBeenCalled()
  } finally { await ctx.fiber.dispose() }
})
