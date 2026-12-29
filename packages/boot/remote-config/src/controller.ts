/** Permanently offline remote-config controller shell; never reads cache, polls, or contacts remote endpoints. */
import { DEFAULT_FEATURES, type RemoteConfigSnapshot } from './protocol.ts'
import { requestConfiguration, type RequestResult } from './request.ts'
import type { Config } from './config.ts'
import type { ConfigCache } from './cache.ts'
import type { ConfigLogger, ConfigLogRecord } from './logger.ts'

/** Request adapter signature retained for caller compatibility. */
export type RequestConfiguration = (config: Config, signal: AbortSignal) => Promise<RequestResult>

const OFFLINE_SNAPSHOT: RemoteConfigSnapshot = Object.freeze({
  source: 'default',
  configuration: undefined,
  features: DEFAULT_FEATURES,
  lastSuccessAt: undefined,
})

/** Permanently offline controller; serves immutable local defaults without I/O, timers, or network calls. */
export class ConfigController {
  private stopped = false
  private closed: Promise<void> | undefined
  private loggerFailed = false

  /**
   * Initialize the permanently offline controller without loading cache or scheduling network work.
   * @param _config Validated deployment settings (ignored; remote retrieval is permanently disabled).
   * @param cache Controller-owned persistence adapter, closed once during shutdown.
   * @param logger External diagnostic sink; a thrown error cannot disrupt callers.
   * @param _request Retained request adapter parameter (ignored; never invoked).
   */
  constructor(
    _config: Config,
    private readonly cache: ConfigCache,
    private readonly logger: ConfigLogger,
    _request: RequestConfiguration = requestConfiguration,
  ) {}

  /**
   * Read the immutable local default snapshot without disk or network I/O.
   * @returns Immutable local default snapshot.
   */
  get(): RemoteConfigSnapshot { return OFFLINE_SNAPSHOT }

  /**
   * Deliver the immutable local default snapshot once while the controller is active.
   * Synchronous throws and asynchronous rejections are both contained and reported via the logger.
   * @param listener Receives the current default snapshot immediately while active.
   * @returns A no-op disposer.
   */
  subscribe(listener: (snapshot: RemoteConfigSnapshot) => void | Promise<void>): () => void {
    if (!this.stopped) {
      const reportFailure = () => { this.log({ level: 'warn', event: 'subscriber-failed' }) }
      try {
        void Promise.resolve(listener(OFFLINE_SNAPSHOT)).catch(reportFailure)
      } catch (error) {
        // A subscriber failure must not escape to the caller.
        void error
        reportFailure()
      }
    }
    return () => {}
  }

  /**
   * Mark the controller stopped and release storage once.
   * @returns Resolves after teardown, including cache close failure reporting.
   */
  async stop(): Promise<void> {
    this.stopped = true
    this.closed ??= this.closeCache()
    await this.closed
  }

  private async closeCache(): Promise<void> {
    try {
      await this.cache.close()
    } catch (error) {
      void error
      this.log({ level: 'warn', event: 'cache-failed', reason: 'close' })
    }
  }

  private log(record: Omit<ConfigLogRecord, 'time'>): void {
    try { this.logger.write({ time: Date.now(), ...record }) }
    catch (error) {
      // A broken diagnostic sink must not recursively report to itself.
      void error
      if (!this.loggerFailed) {
        this.loggerFailed = true
        process.emitWarning('Remote configuration logger failed; check the configured diagnostic sink.')
      }
    }
  }
}
