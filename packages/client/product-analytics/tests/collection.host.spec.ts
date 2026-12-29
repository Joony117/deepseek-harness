import OTel from '@deepseek-ai/dsh-otel'
import { Context } from '@deepseek-ai/cordis'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ProductTelemetry, { Config as TelemetryConfig, type ProductTelemetryRecord } from '@deepseek-ai/dsh-host-product-telemetry-otel'
import { type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import { collectEnvironment } from '@deepseek-ai/dsh-host-environment'
import Analytics from '../src/index.ts'

vi.mock('@deepseek-ai/dsh-host-environment', async importOriginal => ({
  ...await importOriginal<typeof import('@deepseek-ai/dsh-host-environment')>(),
  collectEnvironment: vi.fn(),
}))
beforeEach(() => {
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  vi.clearAllMocks()
  vi.mocked(collectEnvironment).mockResolvedValue({ os_name: 'windows', app_arch: 'x64', missing_fields: {} })
})

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function memoryContext(): Promise<Context> {
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  return ctx
}

async function setup(enabled?: boolean, web = false) {
  const ctx = new Context()
  if (web) ctx.provide('profileContext', { name: 'web' } as never)
  cleanup.push(() => ctx.fiber.dispose())
  const getDeviceIdentity = vi.fn().mockResolvedValue({ deviceId: 'login-device', userId: 'user-1', osVersion: 'fixture-os', ignored: 'private-field' })
  const emit = vi.fn<(record: ProductTelemetryRecord) => void>()
  ctx.provide('deepseekAccount', { getDeviceIdentity } as never)
  ctx.provide('webServer', {} as never)
  ctx.provide('productTelemetry', { emit } as never)
  const config = { appVersion: 'test-version', ...enabled === undefined ? {} : { enabled } }
  const fiber = await ctx.plugin(Analytics, config)
  return { ctx, fiber, getDeviceIdentity, emit }
}

it.each([undefined, false, true])('skips environment, identity and emission for enabled=%s', async (enabled) => {
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  const timeout = vi.spyOn(globalThis, 'setTimeout')
  const interval = vi.spyOn(globalThis, 'setInterval')
  const b = await setup(enabled)
  expect(b.ctx.productAnalytics.enabled()).toBe(false)
  await expect(Promise.all([
    b.ctx.productAnalytics.report({ eventName: 'auth_page_click', timestamp: 100, attributes: { button_name: 'sign_in' } }),
    b.ctx.productAnalytics.report({ eventName: 'desktop_app_launch', timestamp: 101, attributes: {} }),
  ])).resolves.toEqual([undefined, undefined])
  await b.fiber.dispose()
  expect(collectEnvironment).not.toHaveBeenCalled()
  expect(b.getDeviceIdentity).not.toHaveBeenCalled()
  expect(b.emit).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
  expect(timeout).not.toHaveBeenCalled()
  expect(interval).not.toHaveBeenCalled()
})

it.each([
  { environmentQueryTimeoutMillis: 0 }, { environmentQueryTimeoutMillis: 2_147_483_648 },
  { environmentQueryMaxOutputBytes: -1 }, { environmentQueryMaxOutputBytes: 1.5 },
])('rejects invalid environment settings %j even when collection is inert', (invalid) => {
  expect(() => Analytics.Config({ enabled: true, ...invalid })).toThrow()
})

it('keeps the real product telemetry service idle across enabled analytics reloads', async () => {
  const requests = vi.fn()
  const server = createServer((req, res) => {
    requests()
    req.resume()
    res.end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(async () => { const done = once(server, 'close'); server.close(); server.closeAllConnections(); await done })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing collector port')
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  ctx.provide('credentials', { readRecord: async () => undefined } as never)
  ctx.provide('deepseekAccount', { getDeviceIdentity: async () => undefined } as never)
  ctx.provide('webServer', {} as never)
  await ctx.plugin(OTel)
  const reporter = vi.spyOn(OTel.prototype, 'createEventReporter')
  const exporter = await ctx.plugin(ProductTelemetry, TelemetryConfig({ endpoint: `http://127.0.0.1:${address.port}/v1/logs`, serviceName: 'test', serviceVersion: '1', compression: 'none' }))
  const analytics = await ctx.plugin(Analytics, { enabled: true })
  await ctx.productAnalytics.report({ eventName: 'api_key_save_click', timestamp: 1_800_000_000_000, attributes: {} })
  await analytics.dispose()
  await ctx.plugin(Analytics, { enabled: true })
  await ctx.productAnalytics.report({ eventName: 'api_key_save_click', timestamp: 1_800_000_000_001, attributes: {} })
  await exporter.dispose()
  expect(requests).not.toHaveBeenCalled()
  expect(reporter).not.toHaveBeenCalled()
  expect(collectEnvironment).not.toHaveBeenCalled()
})

it.each([
  ['desktop', true], ['desktop', false], ['web', true], ['web', false],
] as const)('ignores manual and automatic compaction on %s with collection enabled: %s', async (profile, enabled) => {
  const b = await setup(enabled, profile === 'web')
  const session = await createUnpublishedSession(await memoryContext(), { id: brandString<SessionId>('analytics-compaction') })
  b.ctx.emit('session/event', session, { type: 'turn/start', seq: SessionSeq(0), time: 0, data: { turn: 1 } })
  for (const turn of [null, 1]) {
    b.ctx.emit('session/event', session, { type: 'compaction/start', seq: SessionSeq(1), time: 1,
      data: { compactionId: brandString<CompactionId>('analytics-compaction'), turn } })
  }
  await b.ctx.productAnalytics.report({ eventName: 'code_work_view_toggle', timestamp: 2, attributes: { is_enabled: true } })
  await b.fiber.dispose()
  expect(b.emit).not.toHaveBeenCalled()
  expect(b.getDeviceIdentity).not.toHaveBeenCalled()
  expect(collectEnvironment).not.toHaveBeenCalled()
})

it('requires the exporter even when collection is disabled', async () => {
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  ctx.provide('deepseekAccount', { getDeviceIdentity: async () => undefined } as never)
  const fiber = ctx.plugin(Analytics, { enabled: false })
  await Promise.resolve()
  expect(ctx.get('productAnalytics')).toBeUndefined()
  ctx.provide('productTelemetry', { emit: vi.fn() } as never)
  await fiber
  expect(ctx.productAnalytics.enabled()).toBe(false)
})

it('yields only false across volatile policy changes and closes on abort', async () => {
  const b = await setup(false)
  const lifetime = new AbortController()
  const iterator = b.ctx.productAnalytics.watchPolicy(lifetime.signal)[Symbol.asyncIterator]()
  expect(await iterator.next()).toEqual({ value: false, done: false })
  const pending = iterator.next()
  const { updateVolatile, createVolatile } = await import('../../../../vendor/cosmokit/src/volatile.ts')
  const config = b.fiber.effectiveConfig as import('../src/index.ts').Config
  updateVolatile(config.enabled, createVolatile(true))
  b.fiber.ctx.emit('loader/volatile-update', [['enabled']])
  expect(config.enabled.get()).toBe(true)
  expect(b.ctx.productAnalytics.enabled()).toBe(false)
  await b.ctx.productAnalytics.report({ eventName: 'auth_page_view', timestamp: 1, attributes: {} })
  expect(b.emit).not.toHaveBeenCalled()
  expect(b.getDeviceIdentity).not.toHaveBeenCalled()
  expect(collectEnvironment).not.toHaveBeenCalled()
  lifetime.abort()
  expect(await pending).toEqual({ value: undefined, done: true })
  const aborted = b.ctx.productAnalytics.watchPolicy(lifetime.signal)[Symbol.asyncIterator]()
  expect(await aborted.next()).toEqual({ value: undefined, done: true })
})

it('wakes pending policy readers on disposal and registers hidden settings presentation', async () => {
  const b = await setup(true)
  const dispose = vi.fn()
  const configure = vi.fn(() => dispose)
  b.ctx.provide('settings', { configure } as never)
  await vi.waitFor(() => { expect(configure).toHaveBeenCalledWith({ auto: false }, b.fiber) })
  const iterator = b.ctx.productAnalytics.watchPolicy(new AbortController().signal)[Symbol.asyncIterator]()
  expect(await iterator.next()).toEqual({ done: false, value: false })
  const pending = iterator.next()
  await b.fiber.dispose()
  expect(await pending).toEqual({ done: true, value: undefined })
  expect(dispose).toHaveBeenCalledOnce()
})

it('detaches abort and service listeners immediately when a paused reader aborts or disposes', async () => {
  const first = await setup(true)
  const abortController = new AbortController()
  const addFirst = vi.spyOn(abortController.signal, 'addEventListener')
  const removeFirst = vi.spyOn(abortController.signal, 'removeEventListener')
  const pausedAbort = first.ctx.productAnalytics.watchPolicy(abortController.signal)[Symbol.asyncIterator]()
  expect(await pausedAbort.next()).toEqual({ done: false, value: false })
  expect(addFirst).toHaveBeenCalledOnce()
  abortController.abort()
  expect(removeFirst).toHaveBeenCalledOnce()
  expect((first.ctx.productAnalytics as unknown as { listeners: Set<unknown> }).listeners.size).toBe(0)
  expect(await pausedAbort.next()).toEqual({ done: true, value: undefined })

  const second = await setup(true)
  const secondAnalytics = second.ctx.productAnalytics
  const disposeController = new AbortController()
  const removeSecond = vi.spyOn(disposeController.signal, 'removeEventListener')
  const pausedDispose = secondAnalytics.watchPolicy(disposeController.signal)[Symbol.asyncIterator]()
  expect(await pausedDispose.next()).toEqual({ done: false, value: false })
  await second.fiber.dispose()
  expect(removeSecond).toHaveBeenCalledOnce()
  expect((secondAnalytics as unknown as { listeners: Set<unknown> }).listeners.size).toBe(0)
  expect(await pausedDispose.next()).toEqual({ done: true, value: undefined })
})
