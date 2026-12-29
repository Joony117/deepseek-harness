/** Permanently disabled browser product analytics shell for Desktop and Web. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
export type {} from '@deepseek-ai/dsh-client-product-analytics/remote'
import type { ProductEventMap } from '../events.ts'
export type {
  AnalyticsPreset, EntryAnalyticsRegion, ProductEvent, ProductEventMap,
  SidebarAnalyticsEntry, SidebarAnalyticsPosition, TrackProductEvent,
} from '../events.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    productAnalytics: ClientAnalytics
  }
}

class ClientAnalytics extends Service {
  constructor(ctx: Context) {
    super(ctx, 'productAnalytics')
  }

  /** Always `false`; browser product analytics are permanently disabled in this fork. */
  get enabled(): boolean {
    return false
  }

  /**
   * Permanent no-op; discards browser interaction events without opening streams or sending RPCs.
   * @param _name - discarded event name.
   * @param _attributes - discarded attributes.
   * @param _timestamp - discarded timestamp.
   */
  track<K extends keyof ProductEventMap>(_name: K, _attributes: ProductEventMap[K], _timestamp = Date.now()): void {}
}

/** Retained for composition compatibility; no RPC streams or reports are opened. */
export const inject = ['remote', 'remote:productAnalytics']

/** @param ctx - browser application context. */
export function apply(ctx: Context): void { ctx.plugin(ClientAnalytics) }
