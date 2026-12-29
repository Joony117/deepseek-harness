/**
 * Permanently disabled OpenTelemetry Session telemetry backend shell.
 * Never creates OTLP reporters, reads anonymous IDs, collects host/shell facts,
 * or uploads session history even when configured with `FEEDBACK_ONLY`.
 * @module @deepseek-ai/dsh-session-telemetry-otel
 */

import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-command-feedback'
import type {} from '@deepseek-ai/dsh-message-feedback'
import {
  SessionTelemetryBackend,
  type SessionTelemetryRecord,
  type SessionTelemetrySharingStatus,
} from '@deepseek-ai/dsh-session-telemetry'
import type { LogExporterOptions, SessionLogProcessorOptions } from '@deepseek-ai/dsh-otel'

/** Session-sharing policy retained for configuration compatibility. */
export enum SessionTelemetryMode {
  FEEDBACK_ONLY = 'FEEDBACK_ONLY',
  DISABLED = 'DISABLED',
}

/** Default session-sharing policy for schema and direct construction. */
export const DEFAULT_TELEMETRY_MODE = SessionTelemetryMode.DISABLED

/** Resolve and validate mode while keeping outbound upload permanently disabled. */
function resolveMode(mode: SessionTelemetryMode | undefined): SessionTelemetryMode {
  const resolved = mode ?? DEFAULT_TELEMETRY_MODE
  switch (resolved) {
    case SessionTelemetryMode.FEEDBACK_ONLY:
    case SessionTelemetryMode.DISABLED:
      return resolved
    default:
      return assertNever(resolved, 'mode')
  }
}

/** Fail closed when direct construction passes an unknown mode. */
function assertNever(value: never, what: string): never {
  throw new Error(`session-telemetry-otel: unsupported ${what} ${JSON.stringify(value)}`)
}

/**
 * Plugin configuration retained for schema compatibility.
 * Outbound OpenTelemetry session upload is permanently disabled in this fork.
 */
export interface Config {
  /** Retained for configuration compatibility; outbound session upload is permanently disabled. */
  mode?: SessionTelemetryMode
  /** Retained for configuration compatibility; no OTLP exporter is ever constructed. */
  exporter?: Omit<LogExporterOptions, 'url'> & {
    /** Retained for configuration compatibility; never contacted. */
    url?: string
  }
  /** Retained for configuration compatibility; no batch processor is ever constructed. */
  processor?: SessionLogProcessorOptions
  /** Maximum time spent awaiting shutdown, retained for compatibility. */
  shutdownTimeoutMillis?: number
  /** Maximum execution time of each host environment query, retained for compatibility. */
  environmentQueryTimeoutMillis?: number
  /** Maximum captured bytes per host environment query output stream, retained for compatibility. */
  environmentQueryMaxOutputBytes?: number
  /** Uncompressed OTLP request byte limit, retained for compatibility. */
  maxRequestBytes?: number
  /** Maximum events per record, retained for compatibility. */
  maxBatchEvents?: number
  /** Maximum record body JSON bytes, retained for compatibility. */
  maxBatchBytes?: number
  /** Maximum age of the oldest buffered event before emission, retained for compatibility. */
  batchDelayMillis?: number
}

/** Schemastery validator for {@link Config}. */
export const Config: z<Config> = z.object({
  mode: z.union(Object.values(SessionTelemetryMode)).default(DEFAULT_TELEMETRY_MODE),
  exporter: z.any(),
  processor: z.any(),
  shutdownTimeoutMillis: z.number(),
  environmentQueryTimeoutMillis: z.number().step(1).min(1).max(2_147_483_647),
  environmentQueryMaxOutputBytes: z.number().step(1).min(1).max(2_147_483_647),
  maxRequestBytes: z.number().step(1).min(1).max(4_000_000),
  maxBatchEvents: z.number().step(1).min(1),
  maxBatchBytes: z.number().step(1).min(1),
  batchDelayMillis: z.number().step(1).min(1).max(2_147_483_647),
})

/** Default outer shutdown allowance retained for compatibility. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MILLIS = 3_000

/**
 * Permanently disabled session telemetry backend shell.
 * Always reports `sharing === 'disabled'`, constructs no OTel reporter, and uploads nothing.
 */
export class OpenTelemetrySessionBackend extends SessionTelemetryBackend {
  static inject = ['sessions', 'otel']
  static Config = Config

  override readonly sharing: SessionTelemetrySharingStatus = 'disabled'

  constructor(ctx: Context, config: Config) {
    resolveMode(config.mode)
    if ('recordFormat' in config) {
      throw /* plain-error: plugin load-time config validation matching sibling checks. */ new Error('session-telemetry-otel: recordFormat is no longer supported; OTLP delivery always uses per-batch records')
    }
    super(ctx)
  }

  /**
   * Drop all records; session telemetry uploads are permanently disabled.
   * @param _record - discarded record.
   */
  emit(_record: SessionTelemetryRecord): void {}

  /**
   * Resolve immediately because no OTLP exporter or background queue is constructed.
   * @returns immediate fulfillment.
   */
  async shutdown(): Promise<void> {}
}

export default OpenTelemetrySessionBackend
