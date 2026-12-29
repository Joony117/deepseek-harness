import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { NPMMIRROR_REGISTRY, OFFICIAL_NPM_REGISTRY } from '@deepseek-ai/dsh-plugin-manager/registry'
import PluginRegistryProbe, { type Config } from '../src/index.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers() })

async function mount(config: Partial<Config> = {}) {
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(PluginRegistryProbe, config)
  return { ctx, probe: ctx.pluginRegistryProbe }
}

function transport() {
  const requests = new Map<string, ReturnType<typeof Promise.withResolvers<Response>> & { signal: AbortSignal }>()
  const fetch = vi.fn((url: string, init: RequestInit) => {
    const signal = init.signal
    if (!signal) throw new Error('Missing probe signal')
    const pending = Promise.withResolvers<Response>()
    const abort = () => { pending.reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    requests.set(url, { ...pending, signal })
    return pending.promise.finally(() => { signal.removeEventListener('abort', abort) })
  })
  vi.stubGlobal('fetch', fetch)
  const request = (registry: string) => {
    const found = requests.get(`${registry}-/ping`)
    if (!found) throw new Error('Probe has not started')
    return found
  }
  return { fetch, request }
}

it.each([undefined, 'true', '1', 'unexpected'])('keeps the Host and browser offline with DSH_LOCAL_ONLY=%s', async (mode) => {
  vi.stubEnv('DSH_LOCAL_ONLY', mode)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
  const { fetch } = transport()
  const config = { remoteLookupsEnabled: true, registryProbeEnabled: true }
  expect(PluginRegistryProbe.Config(config).remoteLookupsEnabled.get()).toBe(false)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(PluginRegistryProbe, config)
  expect(await ctx.pluginRegistryProbe.fastest()).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  ['registry.npmjs.org:443', OFFICIAL_NPM_REGISTRY],
  ['*.npmmirror.com', NPMMIRROR_REGISTRY],
] as const)('probes only the destination permitted by %s', async (rule, registry) => {
  vi.stubEnv('DSH_LOCAL_ONLY', '1')
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', rule)
  const { fetch, request } = transport()
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  expect(PluginRegistryProbe.Config({}).remoteLookupsEnabled.get()).toBe(true)
  expect(PluginRegistryProbe.Config({ remoteLookupsEnabled: false }).remoteLookupsEnabled.get()).toBe(false)
  await ctx.plugin(PluginRegistryProbe, {})
  const result = ctx.pluginRegistryProbe.fastest()
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`${registry}-/ping`, expect.objectContaining({ redirect: 'error' }))
  request(registry).resolve(new Response(null, { status: 204 }))
  expect(await result).toBe(registry)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'other.example')
  expect(await ctx.pluginRegistryProbe.fastest()).toBeNull()
  expect(fetch).toHaveBeenCalledOnce()
})

it.each(['', 'registry.npmjs.org:8443', 'registry.npmmirror.com:80', 'private.example:443', 'cdn.jsdelivr.net'])(
  'does not ping either public registry for %j', async (rule) => {
    vi.stubEnv('DSH_LOCAL_ONLY', '1')
    vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', rule)
    const { fetch } = transport()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(PluginRegistryProbe, {})
    expect(await ctx.pluginRegistryProbe.fastest()).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  },
)

it.each(['0', 'false', 'off'])('syncs registry access on an online Host with DSH_LOCAL_ONLY=%s', (mode) => {
  vi.stubEnv('DSH_LOCAL_ONLY', mode)
  expect(PluginRegistryProbe.Config({}).remoteLookupsEnabled.get()).toBe(true)
  expect(PluginRegistryProbe.Config({ remoteLookupsEnabled: false }).remoteLookupsEnabled.get()).toBe(false)
})

it.each([OFFICIAL_NPM_REGISTRY, NPMMIRROR_REGISTRY])('shares concurrent probes and caches the first successful response from %s', async (winner) => {
  vi.useFakeTimers()
  const { fetch, request } = transport()
  const { probe } = await mount({ registryProbeCacheTtlMs: 50 })
  const first = probe.fastest()
  const shared = probe.fastest()
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch).toHaveBeenCalledWith(`${winner}-/ping`, expect.objectContaining({ redirect: 'error' }))
  const cancel = vi.fn()
  request(winner).resolve(new Response(new ReadableStream({ cancel })))
  expect(await first).toBe(winner)
  expect(await shared).toBe(winner)
  expect(cancel).toHaveBeenCalledOnce()
  const other = winner === OFFICIAL_NPM_REGISTRY ? NPMMIRROR_REGISTRY : OFFICIAL_NPM_REGISTRY
  expect(request(other).signal.aborted).toBe(true)
  expect(await probe.fastest()).toBe(winner)
  expect(fetch).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(50)
  const refreshed = probe.fastest()
  request(other).resolve(new Response(null, { status: 204 }))
  expect(await refreshed).toBe(other)
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('performs no request when disabled', async () => {
  const { fetch } = transport()
  const { probe } = await mount({ registryProbeEnabled: false })
  expect(await probe.fastest()).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})

it('ignores a faster HTTP failure and releases both response bodies', async () => {
  const { request } = transport()
  const { probe } = await mount()
  const result = probe.fastest()
  const cancel = vi.fn()
  request(OFFICIAL_NPM_REGISTRY).resolve(new Response(new ReadableStream({ cancel }), { status: 503 }))
  request(NPMMIRROR_REGISTRY).resolve(new Response(null, { status: 204 }))
  expect(await result).toBe(NPMMIRROR_REGISTRY)
  expect(cancel).toHaveBeenCalledOnce()
})

it('caches unavailable results when both registries fail', async () => {
  const { fetch, request } = transport()
  const { probe } = await mount()
  const result = probe.fastest()
  request(OFFICIAL_NPM_REGISTRY).reject(new TypeError('offline'))
  request(NPMMIRROR_REGISTRY).resolve(new Response(null, { status: 500 }))
  expect(await result).toBeNull()
  expect(await probe.fastest()).toBeNull()
  expect(fetch).toHaveBeenCalledTimes(2)
})

it.each(['timeout', 'dispose'] as const)('settles both pending probes on %s', async (cause) => {
  const { request } = transport()
  const { ctx, probe } = await mount({ registryProbeTimeoutMs: 50 })
  const result = probe.fastest()
  if (cause === 'dispose') await ctx.fiber.dispose()
  expect(await result).toBeNull()
  for (const registry of [OFFICIAL_NPM_REGISTRY, NPMMIRROR_REGISTRY]) expect(request(registry).signal.aborted).toBe(true)
  if (cause === 'dispose') await expect(probe.fastest()).rejects.toThrow()
})

it('chooses by response arrival and awaits response-body cleanup before settling', async () => {
  const { request } = transport()
  const { probe } = await mount()
  const cleanup = Promise.withResolvers<undefined>()
  const cancelled = Promise.withResolvers<undefined>()
  const result = probe.fastest()
  const settled = vi.fn()
  void result.then(settled)
  request(OFFICIAL_NPM_REGISTRY).resolve(new Response(new ReadableStream({
    cancel() { cancelled.resolve(undefined); return cleanup.promise },
  })))
  request(NPMMIRROR_REGISTRY).resolve(new Response(null, { status: 204 }))
  try {
    await cancelled.promise
    expect(settled).not.toHaveBeenCalled()
    cleanup.resolve(undefined)
    expect(await result).toBe(OFFICIAL_NPM_REGISTRY)
  } finally {
    cleanup.resolve(undefined)
    await result
  }
})

it('keeps a successful response when discarding its body rejects', async () => {
  const { request } = transport()
  const { probe } = await mount()
  const result = probe.fastest()
  request(NPMMIRROR_REGISTRY).resolve(new Response(new ReadableStream({
    cancel() { return Promise.reject(new Error('body already aborted')) },
  })))
  expect(await result).toBe(NPMMIRROR_REGISTRY)
})

it.each([
  { registryProbeTimeoutMs: 0 }, { registryProbeTimeoutMs: 2_147_483_648 },
  { registryProbeCacheTtlMs: -1 },
])('rejects invalid probe limits %j', (config) => {
  expect(() => PluginRegistryProbe.Config(config)).toThrow()
})
