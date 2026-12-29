import { afterEach, expect, it, vi } from 'vitest'
import { Config, CONFIG_ENDPOINT } from '../src/config.ts'
import { requestConfiguration } from '../src/request.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each([
  [false, CONFIG_ENDPOINT],
  [true, CONFIG_ENDPOINT],
  [true, 'https://other.test/config'],
] as const)('permanently cancels retrieval without reading identity, timers, or fetch (enabled=%s, endpoint=%s)', async (enabled, endpoint) => {
  const readers = { anonymousId: vi.fn(() => 'home-id'), userId: vi.fn(async () => 'abc') }
  const fetcher = vi.fn()
  const timeout = vi.spyOn(globalThis, 'setTimeout')
  vi.stubGlobal('fetch', fetcher)
  expect(await requestConfiguration(Config({ enabled, endpoint }), new AbortController().signal, readers))
    .toEqual({ kind: 'cancelled' })
  expect(await requestConfiguration(Config({ enabled, endpoint }), AbortSignal.abort(), readers))
    .toEqual({ kind: 'cancelled' })
  expect(readers.anonymousId).not.toHaveBeenCalled()
  expect(readers.userId).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
  expect(timeout).not.toHaveBeenCalled()
})

it.each(['file:///tmp/config', 'https://user:secret@example.com/config', 'https://example.com/#fragment'])('rejects an invalid endpoint %s', (endpoint) => {
  expect(() => Config({ endpoint })).toThrow()
})

it.each([{ retryIntervalsMs: [] }, { timeoutMs: 0 }, { refreshIntervalMs: 2 ** 31 }, { jitterRatio: 1 }])('rejects invalid scheduling configuration', (value) => {
  expect(() => Config(value)).toThrow()
})
