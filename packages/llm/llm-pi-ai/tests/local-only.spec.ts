/** Offline checks for automatic provider discovery and dispatch. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '../src/index.ts'
import { PiAiAdapter } from '../src/adapter.ts'
import { resolveProfiles } from '../src/config.ts'
import { discoverModels } from '../src/discovery.ts'
import { memoryAuth } from './auth-double.ts'

const localOnlyMessage: unknown = expect.stringContaining('Local-only')

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const chunks: T[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

beforeEach(() => {
  vi.stubEnv('DSH_LOCAL_ONLY', undefined)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it.each(['openai', 'anthropic', 'google'])('blocks %s before credential discovery or SDK dispatch', async (provider) => {
  const profiles = resolveProfiles({ [provider]: {} })
  const model = profiles.get(provider)!.piProvider!.getModels()[0]!.id
  const auth = memoryAuth()
  const read = vi.spyOn(auth.credentials, 'read')
  const env = vi.spyOn(auth.authContext, 'env').mockResolvedValue('ambient-fixture')
  const resolveApiKey = vi.fn(async () => undefined)
  const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'))
  const adapter = new PiAiAdapter({ profiles: () => profiles, auth, resolveApiKey })
  const options = { provider, model, messages: [] }
  const prepared = await adapter.prepareCall(provider, model)
  expect(await adapter.listModels(provider)).toEqual([])
  await expect(collect(adapter.stream(options))).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: localOnlyMessage })
  await expect(collect(prepared.stream(options))).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: localOnlyMessage })
  expect(resolveApiKey).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  expect(env).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  expect(await adapter.listModels(provider)).not.toHaveLength(0)
  expect(resolveApiKey).toHaveBeenCalledOnce()
})

it('checks the effective gateway, including allowlist changes after preparation', async () => {
  const profiles = resolveProfiles({ gateway: {
    baseURL: 'https://inference.example.test/v1', api: 'openai-completions', models: [{ id: 'qwen4' }],
  } })
  const resolveApiKey = vi.fn(async () => 'fixture')
  const adapter = new PiAiAdapter({ profiles: () => profiles, auth: memoryAuth(), resolveApiKey })
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', '*.example.test:80')
  expect(await adapter.listModels('gateway')).toEqual([])
  expect(resolveApiKey).not.toHaveBeenCalled()
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', '*.example.test:443')
  expect(await adapter.listModels('gateway')).toMatchObject([{ id: 'qwen4' }])
  const prepared = await adapter.prepareCall('gateway', 'qwen4')
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'example.test')
  await expect(collect(prepared.stream({ provider: 'gateway', model: 'qwen4', messages: [] })))
    .rejects.toMatchObject({ code: 'INVALID_CONFIG', message: localOnlyMessage })
  expect(resolveApiKey).toHaveBeenCalledOnce()
})

it('does not refresh a stale cloud login for a loopback provider', async () => {
  const profiles = resolveProfiles({ openai: { baseURL: 'http://127.0.0.1:8082/v1' } })
  const provider = profiles.get('openai')!.piProvider!
  const refresh = vi.spyOn(provider.auth.oauth!, 'refresh').mockRejectedValue(new Error('unexpected refresh'))
  const auth = memoryAuth({ openai: { type: 'oauth', access: 'fixture', refresh: 'fixture', expires: 1 } })
  const adapter = new PiAiAdapter({ profiles: () => profiles, auth, resolveApiKey: async () => undefined })
  const model = provider.getModels()[0]!.id
  const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'))
  const chunks = await collect(adapter.stream({ provider: 'openai', model, messages: [] }))
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
  expect(refresh).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
})

it('checks draft discovery before reading its stored key and rejects redirects in local-only mode', async () => {
  const stored = vi.fn(() => ({ headers: {}, resolveApiKey: async () => 'fixture' }))
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [{ id: 'm5nano' }] }))
  const request = { baseURL: 'https://models.example.test:8443/v1' }
  await expect(discoverModels(request, stored)).rejects.toMatchObject({ code: 'DISCOVERY_FAILED', message: localOnlyMessage })
  expect(stored).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'models.example.test:80')
  await expect(discoverModels(request, stored)).rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
  expect(stored).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'models.example.test:8443')
  expect(await discoverModels(request, stored)).toMatchObject([{ id: 'm5nano' }])
  expect(stored).toHaveBeenCalledOnce()
  expect(fetcher).toHaveBeenCalledWith('https://models.example.test:8443/v1/models', expect.objectContaining({ redirect: 'error' }))
})

it('distinguishes a permitted custom port from the default HTTPS port during discovery', async () => {
  const stored = vi.fn(() => ({ headers: {}, resolveApiKey: async () => 'fixture' }))
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [{ id: 'local-fixture' }] }))
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'api.example.com:8443')
  await expect(discoverModels({ baseURL: 'https://api.example.com' }, stored)).rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
  expect(stored).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
  await discoverModels({ baseURL: 'https://api.example.com:8443' }, stored)
  expect(fetcher).toHaveBeenCalledWith('https://api.example.com:8443/models', expect.anything())
})

it('reports effective loopback model ids without settings, credentials or a remote listing', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    const mounted = await ctx.plugin(LlmPiAi, { providers: {
      openai: { baseURL: 'http://127.0.0.1:8082/v1', models: [{ id: 'qwen4' }] },
      anthropic: {},
      gateway: { baseURL: 'https://api.example.com:8443', api: 'openai-completions', models: [{ id: 'remote' }] },
      local: { baseURL: 'http://[::1]:8084/v1', api: 'openai-completions', models: [{ id: 'm5nano' }] },
    } })
    const listed = vi.spyOn(ctx.llm, 'listModels')
    expect(ctx.bail('llm/automatic-models', 'openai')).toEqual([{ id: 'qwen4', local: true }])
    expect(ctx.bail('llm/automatic-models', 'local')).toEqual([{ id: 'm5nano', local: true }])
    expect(ctx.bail('llm/automatic-models', 'anthropic')).toEqual([])
    expect(ctx.bail('llm/automatic-models', 'gateway')).toEqual([])
    vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'api.example.com:8443')
    expect(ctx.bail('llm/automatic-models', 'gateway')).toEqual([{ id: 'remote', local: false }])
    expect(ctx.bail('llm/automatic-models', 'other')).toBeUndefined()
    expect(listed).not.toHaveBeenCalled()
    await mounted.dispose()
    expect(ctx.bail('llm/automatic-models', 'openai')).toBeUndefined()
  } finally { await ctx.fiber.dispose() }
})

it('prevents SDK authentication from moving a loopback request to a different host', async () => {
  const profiles = resolveProfiles({ openai: { baseURL: 'http://localhost:8082/v1' } })
  const provider = profiles.get('openai')!.piProvider!
  const resolve = vi.spyOn(provider.auth.apiKey!, 'resolve').mockResolvedValue({
    source: 'fixture', auth: { apiKey: 'fixture', baseUrl: 'https://other.example/v1' },
  })
  const dispatch = vi.spyOn(provider, 'streamSimple').mockImplementation(() => { throw new Error('unexpected dispatch') })
  const adapter = new PiAiAdapter({ profiles: () => profiles, auth: memoryAuth(), resolveApiKey: async () => undefined })
  const model = provider.getModels()[0]!.id
  const chunks = await collect(adapter.stream({ provider: 'openai', model, messages: [] }))
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
  expect(resolve).toHaveBeenCalledOnce()
  expect(dispatch).not.toHaveBeenCalled()
})
