import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import * as Analytics from '../src/client/index.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function setup(policy = true) {
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  const report = vi.fn().mockResolvedValue({ ok: true, value: undefined })
  const enabled = vi.fn().mockResolvedValue(policy)
  const watchPolicy = vi.fn(async function* () { yield policy })
  const stream = vi.fn(() => ({
    async *[Symbol.asyncIterator]() { yield { value: policy, accept: () => {} } },
    dispose: async () => {},
  }))
  class TracedRemote extends Service {
    constructor(ctx: Context) { super(ctx, 'remote') }
    $stream = stream
  }
  await ctx.plugin(TracedRemote)
  await ctx.plugin({ apply(child: Context) { child.provide('remote:productAnalytics', { report, enabled, watchPolicy } as never) } })
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  const timeout = vi.spyOn(globalThis, 'setTimeout')
  const interval = vi.spyOn(globalThis, 'setInterval')
  const fiber = await ctx.plugin(Analytics)
  return { ctx, fiber, report, enabled, watchPolicy, stream, fetcher, timeout, interval }
}

it.each([true, false])('ignores Host policy %s and never opens an analytics stream or submits events', async (policy) => {
  const b = await setup(policy)
  const analytics = b.ctx.productAnalytics
  expect(analytics.enabled).toBe(false)
  analytics.track('sidebar_menu_click', { menu_name: 'new_session' }, 123)
  analytics.track('auth_page_view', {})
  analytics.track('auth_page_click', { button_name: 'sign_in' })
  await b.fiber.dispose()
  expect(b.ctx.get('productAnalytics')).toBeUndefined()
  expect(analytics.enabled).toBe(false)
  analytics.track('auth_page_view', {})
  expect(b.stream).not.toHaveBeenCalled()
  expect(b.watchPolicy).not.toHaveBeenCalled()
  expect(b.enabled).not.toHaveBeenCalled()
  expect(b.report).not.toHaveBeenCalled()
  expect(b.fetcher).not.toHaveBeenCalled()
  expect(b.timeout).not.toHaveBeenCalled()
  expect(b.interval).not.toHaveBeenCalled()
})

it('keeps a consumer without the analytics Remote namespace disabled', async () => {
  const b = await setup()
  let click!: () => void
  await b.ctx.plugin({
    inject: ['remote'],
    apply(ctx: Context) {
      click = () => {
        expect(ctx.get('productAnalytics')?.enabled).toBe(false)
        ctx.get('productAnalytics')?.track('sidebar_menu_click', { menu_name: 'plugin' })
      }
    },
  })
  click()
  expect(b.stream).not.toHaveBeenCalled()
  expect(b.report).not.toHaveBeenCalled()
})
