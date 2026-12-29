/** Host registry-response probing for the plugin installation dialog. */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { isLocalOnlyEnabled, isUrlDestinationAllowed, parseAllowHostEntries } from '@deepseek-ai/dsh-http-proxy'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/cordis' {
  interface Context {
    pluginRegistryProbe: PluginRegistryProbe
  }
}

const REGISTRY_PINGS = ['https://registry.npmjs.org/-/ping', 'https://registry.npmmirror.com/-/ping']

/** Registry-probe deadline and process-local cache policy. */
export interface Config {
  /** Permit version, registry and detail lookups subject to the Host destination policy. */
  remoteLookupsEnabled: boolean
  /** Whether the dialog can compare the public npm registries. */
  registryProbeEnabled: boolean
  /** Deadline for the parallel HTTPS probes, including response cleanup. */
  registryProbeTimeoutMs: number
  /** Lifetime of a winning registry or unavailable result. */
  registryProbeCacheTtlMs: number
}

type ResolvedConfig = Omit<Config, 'remoteLookupsEnabled'> & {
  /** Allow registry and CDN lookups only when both the Host environment and plugin setting allow them. */
  remoteLookupsEnabled: Volatile<boolean>
}

/** Compares public registry responses on the Host; the Client owns the initial selection. */
export default class PluginRegistryProbe extends TypertRemoteService {
  static Config: z<Partial<Config>, ResolvedConfig> = z.object({
    // The browser can ask the Host for lookups. PluginManager checks each configured registry
    // and CDN at dispatch, and fastest() checks the two public ping targets independently.
    remoteLookupsEnabled: z.transform(z.boolean(), enabled =>
      enabled && (!isLocalOnlyEnabled() || parseAllowHostEntries().length > 0),
    ).default(true).volatile(),
    registryProbeEnabled: z.boolean().default(true),
    registryProbeTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(1500),
    registryProbeCacheTtlMs: z.natural().default(300000),
  })

  private readonly lifetime = new AbortController()
  private pending: Promise<string | null> | undefined
  private cached: { registry: string | null; expiresAt: number } | undefined

  constructor(ctx: Context, private readonly config: ResolvedConfig) {
    super(ctx, 'pluginRegistryProbe')
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await this.pending
    })
  }

  /**
   * Race npm and npmmirror HTTPS ping responses through the Host's fetch proxy.
   * Concurrent readers share a probe; a winner cancels and awaits the other request.
   * @returns the first registry with a successful response, or null when disabled or neither responds successfully; results are cached.
   * @throws rejects when the service has been unloaded.
   */
  @Remote
  async fastest(): Promise<string | null> {
    this.lifetime.signal.throwIfAborted()
    if (!this.config.remoteLookupsEnabled.get() || !this.config.registryProbeEnabled) return null
    const endpoints = REGISTRY_PINGS.filter(url => isUrlDestinationAllowed(url))
    if (endpoints.length === 0) return null
    if (this.cached !== undefined && this.cached.expiresAt > Date.now()
      && (this.cached.registry === null || isUrlDestinationAllowed(this.cached.registry))) return this.cached.registry
    this.pending ??= this.probe(endpoints).finally(() => { this.pending = undefined })
    return this.pending
  }

  private async probe(endpoints: readonly string[]): Promise<string | null> {
    const finished = new AbortController()
    const signal = AbortSignal.any([this.lifetime.signal, finished.signal, AbortSignal.timeout(this.config.registryProbeTimeoutMs)])
    const requests = endpoints.map(async endpoint => ({
      registry: new URL('/', endpoint).href,
      response: await fetch(endpoint, { signal, redirect: 'error' }),
    }))
    const successful = requests.map(async (request) => {
      const { registry, response } = await request
      if (!response.ok) throw new Error(`Registry ping returned HTTP ${response.status}`)
      return registry
    })
    let registry: string | null
    try {
      registry = await Promise.any(successful)
    } catch (_unavailableRegistries) {
      registry = null
    } finally {
      finished.abort()
      const responses = await Promise.allSettled(requests)
      await Promise.allSettled(responses.map(async (result) => {
        if (result.status === 'fulfilled') await result.value.response.body?.cancel()
      }))
    }
    if (!this.lifetime.signal.aborted) this.cached = { registry, expiresAt: Date.now() + this.config.registryProbeCacheTtlMs }
    return registry
  }
}
