import OTel from '@deepseek-ai/dsh-otel'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SeverityNumber } from '@opentelemetry/api-logs'
import ProductTelemetry, { Config } from '../src/index.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  try {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  } finally {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

beforeEach(() => {
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  vi.stubEnv('OTEL_EXPORTER_OTLP_COMPRESSION', undefined)
  vi.stubEnv('OTEL_EXPORTER_OTLP_LOGS_COMPRESSION', undefined)
})

async function collector() {
  const requests = vi.fn()
  const server = createServer((req, res) => {
    requests()
    req.resume()
    res.end('{}')
  })
  cleanup.push(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('collector has no port')
  return { requests, endpoint: `http://127.0.0.1:${address.port}/v1/logs` }
}

function config(endpoint: string, overrides: Partial<Config> = {}): Config {
  return Config({ endpoint, serviceName: 'synthetic-test', serviceVersion: '1', scheduledDelayMillis: 60_000, ...overrides })
}

function context() {
  const ctx = new Context()
  const ready = ctx.plugin(OTel)
  cleanup.push(async () => { await ready; await ctx.fiber.dispose() })
  return ctx
}

const event = { eventName: 'telemetry.synthetic', body: 'Synthetic test', timestamp: 1_800_000_000_000 }

describe('explicit product telemetry', () => {
  it.each(['gzip', 'none', undefined] as const)('discards typed events with %s compression and removes the service', async (compression) => {
    const target = await collector()
    const ctx = context()
    const reporter = vi.spyOn(OTel.prototype, 'createEventReporter')
    const sessionReporter = vi.spyOn(OTel.prototype, 'createSessionLogReporter')
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    const interval = vi.spyOn(globalThis, 'setInterval')
    const fiber = await ctx.plugin(ProductTelemetry, config(target.endpoint, {
      ...compression === undefined ? {} : { compression },
      maxExportBatchSize: 1, maxQueueSize: 1, scheduledDelayMillis: 1,
    }))
    const service = ctx.productTelemetry
    service.emit({ ...event, attributes: { text: 'test', count: 2, duration: 1.5, synthetic: true, model: { provider: 'test', count: 1, enabled: false } } })
    service.emit({ ...event, severityNumber: SeverityNumber.ERROR })
    await fiber.dispose()
    expect(ctx.get('productTelemetry')).toBeUndefined()
    service.emit(event)
    expect(reporter).not.toHaveBeenCalled()
    expect(sessionReporter).not.toHaveBeenCalled()
    expect(target.requests).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
    expect(timeout).not.toHaveBeenCalled()
    expect(interval).not.toHaveBeenCalled()
  })

  it.each(['OTEL_EXPORTER_OTLP_COMPRESSION', 'OTEL_EXPORTER_OTLP_LOGS_COMPRESSION'])(
    'ignores configured headers and %s on a partial batch', async (name) => {
      vi.stubEnv(name, 'gzip')
      vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'x-user-id=synthetic-user')
      vi.stubEnv('OTEL_EXPORTER_OTLP_LOGS_HEADERS', 'x-channel=other-collector')
      const target = await collector()
      const ctx = context()
      const reporter = vi.spyOn(OTel.prototype, 'createEventReporter')
      const fiber = await ctx.plugin(ProductTelemetry, config(target.endpoint))
      ctx.productTelemetry.emit(event)
      await fiber.dispose()
      expect(reporter).not.toHaveBeenCalled()
      expect(target.requests).not.toHaveBeenCalled()
      expect(process.env['OTEL_EXPORTER_OTLP_HEADERS']).toBe('x-user-id=synthetic-user')
    },
  )

  it('does not export on mount or empty shutdown', async () => {
    const target = await collector()
    const fiber = await context().plugin(ProductTelemetry, config(target.endpoint))
    await fiber.dispose()
    expect(target.requests).not.toHaveBeenCalled()
  })

  it.each([
    { endpoint: 'broken' }, { endpoint: 'ftp://collector.test/logs' },
    { channel: '' }, { channel: 'bad\nchannel' }, { channel: '中文' }, { timeoutMillis: 0 },
    { maxExportBatchSize: 0 }, { maxExportBatchSize: 2, maxQueueSize: 1 },
    { maxQueueSize: -1 }, { scheduledDelayMillis: 0 }, { exportTimeoutMillis: Infinity },
    { shutdownTimeoutMillis: 2_147_483_648 },
  ])('rejects invalid configuration %j before exposing the service', (invalid) => {
    const ctx = context()
    expect(() => new ProductTelemetry(ctx, config('http://collector.test/v1/logs', invalid))).toThrow()
    expect(ctx.get('productTelemetry')).toBeUndefined()
  })

  it.each([
    [{ endpoint: 'broken' }, 'endpoint must be a valid HTTP(S) URL'],
    [{ channel: 'bad\nchannel' }, 'channel must be a valid HTTP header value'],
  ] as const)('names invalid transport fields before registering the service', (invalid, message) => {
    const ctx = context()
    expect(() => new ProductTelemetry(ctx, config('http://collector.test/v1/logs', invalid)))
      .toThrow(`product-telemetry-otel: ${message}`)
    expect(ctx.get('productTelemetry')).toBeUndefined()
  })
})

it('removes the dependent product service without delivery when the shared OTel plugin unloads', async () => {
  const target = await collector()
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  const service = await ctx.plugin(OTel)
  await ctx.plugin(ProductTelemetry, config(target.endpoint))
  ctx.productTelemetry.emit(event)
  await service.dispose()
  expect(ctx.get('otel')).toBeUndefined()
  expect(ctx.get('productTelemetry')).toBeUndefined()
  expect(target.requests).not.toHaveBeenCalled()
})
