/** Permanently disabled product analytics RPC shell; collects and emits nothing under any configuration. */
import { type Context, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-host-product-telemetry-otel'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-compaction/types'
import type { ProductEvent } from './events.ts'

/** Application-owned collection policy retained for schema compatibility (permanently disabled in this fork). */
export interface Config {
  /** Retained for configuration compatibility; product analytics collection is permanently disabled. */
  enabled: Volatile<boolean>
  /** Running application release, absent when unavailable. */
  appVersion?: string
  /** Maximum execution time per static environment query, in milliseconds. */
  environmentQueryTimeoutMillis: number
  /** Maximum captured bytes per environment query output stream. */
  environmentQueryMaxOutputBytes: number
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    productAnalytics: ProductAnalytics
  }
}

/** Permanently disabled product analytics service shell; never reads identity, host facts, or emits telemetry. */
export default class ProductAnalytics extends TypertRemoteService {
  static inject = ['deepseekAccount', 'productTelemetry']
  static Config = z.object({
    enabled: z.boolean().default(false).volatile(), appVersion: z.string(),
    environmentQueryTimeoutMillis: z.number().step(1).min(1).max(2_147_483_647).default(5000),
    environmentQueryMaxOutputBytes: z.number().step(1).min(1).max(2_147_483_647).default(16384),
  })
  private active = true
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context, _config: Config) {
    super(ctx, 'productAnalytics')
    ctx.effect(() => () => {
      this.active = false
      for (const listener of [...this.listeners]) listener()
    })
    ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  }

  /**
   * Read the collection policy; always returns `false` because product analytics are permanently disabled.
   * @returns always `false`.
   */
  @Remote
  enabled(): boolean { return false }

  /**
   * Stream the disabled collection policy (`false`) until cancellation or service disposal.
   * @param signal - subscriber lifetime.
   * @returns single `false` policy value until abort or disposal.
   */
  @Remote({ mode: 'stream' })
  async *watchPolicy(signal: AbortSignal): AsyncIterable<boolean> {
    if (!this.active || signal.aborted) return
    const done = Promise.withResolvers<void>()
    const stop = (): void => {
      this.listeners.delete(stop)
      signal.removeEventListener('abort', stop)
      done.resolve()
    }
    this.listeners.add(stop)
    signal.addEventListener('abort', stop, { once: true })
    try {
      yield false
      await done.promise
    } finally {
      stop()
    }
  }

  /**
   * Permanent no-op; discards all product events without inspecting identity, host facts, or telemetry sinks.
   * @param event - discarded event.
   * @returns immediate fulfillment.
   */
  @Remote
  report(event: ProductEvent): Promise<void> {
    void event
    return Promise.resolve()
  }
}
