import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfigController, type RequestConfiguration } from '../src/controller.ts'
import { Config } from '../src/config.ts'
import { configurationSchema, type RemoteConfigSnapshot } from '../src/protocol.ts'
import type { ConfigCache, CacheEntry } from '../src/cache.ts'
import { bridgeLogger, type ConfigLogRecord } from '../src/logger.ts'

const configuration = configurationSchema.parse({ schema_version: 1, revision: 'one', features: {} })
const config = Config({ enabled: true, refreshIntervalMs: 100, retryIntervalsMs: [10, 20, 30], jitterRatio: 0 })
const owners: ConfigController[] = []

function setup(request?: RequestConfiguration, saved?: CacheEntry) {
  const records: ConfigLogRecord[] = []
  const cache = { load: vi.fn(async () => saved), save: vi.fn<ConfigCache['save']>(async () => {}), close: vi.fn(async () => {}) }
  const controller = new ConfigController(config, cache, { write: record => records.push(record) }, request)
  owners.push(controller)
  return { controller, cache, records }
}

async function settle() { for (let n = 0; n < 5; n++) await Promise.resolve() }

afterEach(async () => {
  await Promise.all(owners.splice(0).map(c => c.stop()))
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('permanently offline remote configuration controller', () => {
  it('serves the immutable default snapshot without opening cache, requesting configuration, or scheduling timers', async () => {
    const request = vi.fn<RequestConfiguration>(async () => ({ kind: 'success', configuration }))
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    const { controller, cache } = setup(request, { endpoint: config.endpoint, fetchedAt: 123, configuration })
    const listener = vi.fn<(snapshot: RemoteConfigSnapshot) => void>()
    const unsubscribe = controller.subscribe(listener)
    await settle()
    expect(controller.get()).toStrictEqual({
      source: 'default',
      configuration: undefined,
      features: { auto_enable_experimental_plugins: false },
      lastSuccessAt: undefined,
    })
    expect(Object.isFrozen(controller.get())).toBe(true)
    expect(listener).toHaveBeenCalledExactlyOnceWith(controller.get())
    unsubscribe()
    expect(cache.load).not.toHaveBeenCalled()
    expect(cache.save).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
    expect(timeout).not.toHaveBeenCalled()
    await controller.stop()
    await controller.stop()
    expect(cache.close).toHaveBeenCalledOnce()
  })

  it('contains synchronous and asynchronous subscriber failures and ignores subscriptions after stop', async () => {
    const { controller, records } = setup()
    const observer = vi.fn<(snapshot: RemoteConfigSnapshot) => void>()
    const syncDispose = controller.subscribe(() => { throw new Error('sync consumer failure') })
    const asyncDispose = controller.subscribe(async () => { throw new Error('async consumer failure') })
    const okDispose = controller.subscribe(observer)
    await settle()
    expect(observer).toHaveBeenCalledExactlyOnceWith(controller.get())
    expect(records.filter(record => record.event === 'subscriber-failed')).toHaveLength(2)
    syncDispose()
    asyncDispose()
    okDispose()
    await controller.stop()
    const afterStop = vi.fn()
    controller.subscribe(afterStop)()
    expect(afterStop).not.toHaveBeenCalled()
  })

  it('contains a broken logger and reports it only once', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const controller = new ConfigController(
      config,
      { load: async () => undefined, save: async () => {}, close: async () => { throw new Error('close failed') } },
      { write: () => { throw new Error('logger offline') } },
    )
    owners.push(controller)
    controller.subscribe(() => { throw new Error('boom 1') })
    controller.subscribe(() => { throw new Error('boom 2') })
    await controller.stop()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(controller.get().source).toBe('default')
  })

  it('reports shutdown storage failures', async () => {
    const records: ConfigLogRecord[] = []
    const controller = new ConfigController(
      config,
      { load: async () => undefined, save: async () => {}, close: async () => { throw new Error('close failed') } },
      { write: record => records.push(record) },
    )
    owners.push(controller)
    await controller.stop()
    expect(records).toEqual([expect.objectContaining({ level: 'warn', event: 'cache-failed', reason: 'close' })])
  })

  it('forwards structured records through bridgeLogger at their declared levels', () => {
    const hostLogger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
    const sink = bridgeLogger(hostLogger)
    const record: ConfigLogRecord = { time: 1, level: 'warn', event: 'subscriber-failed' }
    sink.write(record)
    expect(hostLogger.warn).toHaveBeenCalledExactlyOnceWith('Remote configuration: %o', record)
    expect(hostLogger.info).not.toHaveBeenCalled()
    expect(hostLogger.debug).not.toHaveBeenCalled()
  })
})
