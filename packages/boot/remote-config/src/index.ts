/** Read-only remote configuration service stub; permanently offline with local defaults only. */
import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type { ConfigLogger } from './logger.ts'
import { Config } from './config.ts'
import { DEFAULT_FEATURES, type RemoteConfigSnapshot } from './protocol.ts'

export type { Config } from './config.ts'
export type { Configuration, RemoteConfigSnapshot } from './protocol.ts'
export type { ConfigLogger, ConfigLogRecord } from './logger.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Local default remote-config snapshot; outbound polling is permanently disabled in this fork. */
    remoteConfig: RemoteConfig
  }
}

const OFFLINE_SNAPSHOT: RemoteConfigSnapshot = Object.freeze({
  source: 'default',
  configuration: undefined,
  features: DEFAULT_FEATURES,
  lastSuccessAt: undefined,
})

/** Permanently offline remote-config service shell; never reads anonymous IDs, timers, or network endpoints. */
export class RemoteConfig extends Service {
  static inject = ['storageDomain']
  static Config = Config

  /**
   * @param ctx Host service and lifetime owner.
   * @param _config Validated configuration (ignored; remote polling is permanently disabled).
   * @param _logger Optional diagnostic sink retained for constructor compatibility.
   */
  constructor(ctx: Context, _config: Config, _logger?: ConfigLogger) {
    super(ctx, 'remoteConfig')
  }

  /**
   * Return the immutable local default snapshot without I/O or network traffic.
   * @returns Immutable local default snapshot.
   */
  get(): RemoteConfigSnapshot { return OFFLINE_SNAPSHOT }

  /**
   * Deliver the immutable local default snapshot once without starting background polling.
   * @param listener Receives the immutable default snapshot.
   * @returns A no-op disposer.
   */
  subscribe(listener: (snapshot: RemoteConfigSnapshot) => void | Promise<void>): () => void {
    try {
      void Promise.resolve(listener(OFFLINE_SNAPSHOT)).catch(() => undefined)
    } catch (error) {
      // Contain synchronous subscriber failures so callers always receive a disposer.
      void error
    }
    return () => {}
  }
}

export default RemoteConfig
