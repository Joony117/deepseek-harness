/** Resolve automatic model routes from the active registry without loading remote catalogs. */
import type { Context } from '@deepseek-ai/cordis'
import type { LlmConfigurableProvider } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import { isUrlDestinationAllowed } from '@deepseek-ai/dsh-http-proxy'
import { isAllowedEgressUrl, isLocalOnlyMode } from './egress.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Read a provider's permitted static models without resolving credentials or fetching a catalog.
     * @mode bail
     * @param provider - active route id.
     * @returns model ids and loopback status, or undefined for a route this adapter does not own.
     */
    'llm/automatic-models'(provider: string): readonly { id: string; local: boolean }[] | undefined
  }
}

interface Route {
  readonly local: boolean
  readonly firstModel: string | undefined
  readonly models?: readonly { id: string; local: boolean }[]
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
}

function defaultEndpoint(entry: LlmConfigurableProvider): string | undefined {
  if (entry.defaultBaseURL !== undefined) return entry.defaultBaseURL
  // The two native DeepSeek adapters publish a settings path but no default URL.
  if (entry.provider === 'deepseek-official' || entry.provider === 'deepseek-account') {
    return process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com'
  }
  return undefined
}

/**
 * Read effective endpoints and the first explicitly configured model for each active permitted provider.
 * @param ctx - Host registry and optional live settings.
 * @returns permitted routes in registration order, or undefined when unrestricted or no registry is mounted.
 */
export function permittedModelRoutes(ctx: Context): ReadonlyMap<string, Route> | undefined {
  const llm = ctx.get('llm')
  if (llm === undefined || !isLocalOnlyMode()) return undefined
  const directory = new Map(llm.listConfigurableProviders().map(entry => [entry.provider, entry]))
  let settings: readonly { ns: string; value: unknown }[] | undefined
  const routes = new Map<string, Route>()
  for (const { id } of llm.listProviders()) {
    const available = ctx.bail('llm/automatic-models', id)
    if (available !== undefined) {
      if (available.length > 0) {
        const local = available.find(model => model.local)
        routes.set(id, { local: local !== undefined, firstModel: local?.id, models: available })
      }
      continue
    }
    const entry = directory.get(id)
    if (entry === undefined) continue
    settings ??= ctx.get('settings')?.describe({ redactSecrets: true }) ?? []
    let profile: unknown = settings.find(row => row.ns === entry.settingsNs)?.value
    for (const key of entry.settingsPath) profile = field(profile, key)
    const endpoint = field(profile, 'baseURL') ?? defaultEndpoint(entry)
    if (typeof endpoint !== 'string' || !isAllowedEgressUrl(endpoint)) continue
    const models = field(profile, 'models')
    const first = Array.isArray(models) ? field(models[0], 'id') : undefined
    routes.set(id, {
      local: isUrlDestinationAllowed(endpoint, {}),
      firstModel: typeof first === 'string' && first.length > 0 ? first : undefined,
    })
  }
  return routes
}
