/** Permanently disabled Host product-telemetry OTLP sender shell. */
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { validateHeaderValue } from 'node:http'
import type { OTelEventRecord, OTelEventScalar } from '@deepseek-ai/dsh-otel'

declare module '@deepseek-ai/cordis' {
  interface Context { productTelemetry: ProductTelemetry }
}

/** Caller-selected ordinary analytics record. */
export type ProductTelemetryRecord = OTelEventRecord
/** Scalar values accepted in product attributes. */
export type ProductTelemetryScalar = OTelEventScalar

/** Collector routing, application identity, and batch settings retained for schema compatibility. */
export interface Config {
  /** Full HTTP(S) logs URL (retained for validation compatibility; never contacted). */
  endpoint: string
  /** Collector routing header. */
  channel: string
  /** Resource service.name supplied by the application composition. */
  serviceName: string
  /** Resource service.version supplied by the application composition. */
  serviceVersion: string
  /** Compression preference retained for compatibility. */
  compression?: 'none' | 'gzip'
  /** Maximum records per export; must not exceed maxQueueSize. */
  maxExportBatchSize: number
  /** Maximum queued records. */
  maxQueueSize: number
  /** Delay before exporting a partial batch. */
  scheduledDelayMillis: number
  /** Exporter HTTP deadline. */
  timeoutMillis: number
  /** Processor deadline for one batch export. */
  exportTimeoutMillis: number
  /** Drain deadline. */
  shutdownTimeoutMillis: number
}

const positiveInteger = () => z.number().step(1).min(1).max(2_147_483_647)

/** Loader validation and defaults for application compositions. */
export const Config: z<Partial<Config>, Config> = z.object({
  endpoint: z.string().default('https://dsh-otel-collector.deepseeksvc.com/v1/logs'),
  channel: z.string().min(1).default('dsh_otel_report'),
  serviceName: z.string().required(),
  serviceVersion: z.string().required(),
  compression: z.union(['none', 'gzip']),
  maxExportBatchSize: positiveInteger().default(512),
  maxQueueSize: positiveInteger().default(2048),
  scheduledDelayMillis: positiveInteger().default(30000),
  timeoutMillis: positiveInteger().default(15000),
  exportTimeoutMillis: positiveInteger().default(20000),
  shutdownTimeoutMillis: positiveInteger().default(21000),
})

/** Permanently disabled Host analytics sender shell; never constructs an OTLP exporter or sends events. */
export default class ProductTelemetry extends Service {
  static inject = ['otel']
  static Config = Config

  constructor(ctx: Context, config: Config) {
    let endpoint: URL
    try {
      endpoint = new URL(config.endpoint)
    } catch (cause) {
      throw new Error('product-telemetry-otel: endpoint must be a valid HTTP(S) URL', { cause })
    }
    try {
      validateHeaderValue('x-channel', config.channel)
    } catch (cause) {
      throw new Error('product-telemetry-otel: channel must be a valid HTTP header value', { cause })
    }
    if (!['http:', 'https:'].includes(endpoint.protocol)) {
      throw new Error('product-telemetry-otel: endpoint must use HTTP or HTTPS')
    }
    if (config.maxExportBatchSize > config.maxQueueSize) {
      throw new Error('product-telemetry-otel: maxExportBatchSize must not exceed maxQueueSize')
    }
    super(ctx, 'productTelemetry')
  }

  /**
   * Permanent no-op; discards all product telemetry records without opening any OTLP exporter.
   * @param _record - discarded record.
   */
  emit(_record: ProductTelemetryRecord): void {}
}
