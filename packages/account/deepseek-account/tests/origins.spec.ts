/** Notification destinations are independent of Platform account and browser destinations. */
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuthorizationService from '@deepseek-ai/dsh-authorization'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { AccountNotificationId } from '@deepseek-ai/dsh-deepseek-account'
import { DeepSeekAccount, type Config } from '../src/index.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function fixture(issuer: string, config: Config = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-account-origin-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(LocalCredentialProvider, { path: join(home, 'credentials.yaml'), watch: false })
  await ctx.plugin(AuthorizationService)
  await ctx.credentials.modifyRecord(credentialKey('deepseek-account-platform', 'default'), () => Promise.resolve({
    kind: 'grant', payload: { version: 1, token: 'fixture-token', issuer },
  }))
  await ctx.plugin(DeepSeekAccount, config)
  return ctx.deepseekAccount
}

it('routes only notification APIs to Harness while account APIs and pages stay on Platform', async () => {
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  const account = await fixture('https://platform.deepseek.com')
  expect(await account.getState()).toMatchObject({ status: 'credential-stored', links: {
    usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: 'https://platform.deepseek.com/top_up',
  } })
  expect(await account.getPlatformSession()).toMatchObject({ origin: 'https://platform.deepseek.com', token: 'fixture-token' })
  const id = 'f487920c-a8d5-59b6-90f0-b787adc97980' as AccountNotificationId
  const content = { id, created_at: '2026-10-28T06:12:11Z', display_until: null, title: 'News', body: 'Content', actions: [] }
  const requests: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (typeof input !== 'string') throw new Error('expected a URL string')
    const url = input
    requests.push(url)
    const path = new URL(url).pathname
    const payload = path === '/auth-api/v0/users/current' ? { id: 'account', email: '' }
      : path === '/api/v0/users/get_user_summary' ? { normal_wallets: [], bonus_wallets: [] }
        : path.endsWith('/list') ? { notifications: [content], next_poll_after: 600 }
          : path.endsWith('/content') ? content : { acked: true }
    return new Response(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: payload } }))
  })
  const client = { version: 'test', locale: 'en', timezoneOffsetSeconds: 0 }
  expect(await account.getProfile(client)).toMatchObject({ status: 'ready' })
  expect(await account.getBalance(client)).toMatchObject({ status: 'ready' })
  expect((await account.getNotifications(client))?.notifications[0]?.id).toBe(id)
  expect((await account.getNotificationContent(id, client))?.id).toBe(id)
  expect(await account.reportNotificationEvent(id, 'dismissed', client)).toBe(true)
  expect(requests).toEqual([
    'https://platform.deepseek.com/auth-api/v0/users/current',
    'https://platform.deepseek.com/api/v0/users/get_user_summary',
    'https://harness.deepseek.com/api/v0/users/notifications/list',
    `https://harness.deepseek.com/api/v0/users/notifications/content?id=${id}`,
    'https://harness.deepseek.com/api/v0/users/notifications/events',
  ])
})

it('keeps private grants and embedded pages on Platform while allowing a notification origin override', async () => {
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'private.example, notifications.example:443')
  const rejected = await fixture('https://platform.deepseek.com', { platformOrigin: 'https://private.example' })
  expect(await rejected.getState()).toMatchObject({ status: 'signed-out' })
  const account = await fixture('https://private.example', {
    platformOrigin: 'https://private.example', harnessOrigin: 'https://notifications.example',
    requestHeaders: { 'x-deployment': 'base' }, accountRequestHeaders: { 'x-account': 'account' },
  })
  expect(await account.getPlatformSession()).toMatchObject({
    origin: 'https://private.example', token: 'fixture-token',
    requestHeaders: { 'x-deployment': 'base', 'x-account': 'account' },
  })
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    expect(input).toBe('https://notifications.example/api/v0/users/notifications/list')
    expect(init?.headers).toMatchObject({ 'x-deployment': 'base', 'x-account': 'account', 'x-dsh-auth-token': 'fixture-token' })
    return new Response(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: { notifications: [], next_poll_after: 600 } } }))
  })
  await account.getNotifications({ version: 'test', locale: 'en', timezoneOffsetSeconds: 0 })
  expect(fetcher).toHaveBeenCalledOnce()
})

it.each(['http://remote.example', 'https://notifications.example/path'])(
  'rejects the invalid notification origin %s during initialization', async (harnessOrigin) => {
    await expect(fixture('https://platform.deepseek.com', { harnessOrigin })).rejects.toThrow('harnessOrigin')
  },
)

it('leaves a stored grant intact without making startup, repeat, display or sign-out requests', async () => {
  vi.stubEnv('DSH_LOCAL_ONLY', undefined)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
  const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected account request'))
  const account = await fixture('https://platform.deepseek.com')
  const client = { version: 'test', locale: 'en', timezoneOffsetSeconds: 0 }
  const id = 'f487920c-a8d5-59b6-90f0-b787adc97980' as AccountNotificationId
  for (let poll = 0; poll < 2; poll++) {
    expect(await account.getProfile(client)).toBeNull()
    expect(await account.getBalance(client)).toBeNull()
    expect(await account.getNotifications(client)).toBeNull()
    expect(await account.getNotificationContent(id, client)).toBeNull()
    expect(await account.reportNotificationEvent(id, 'displayed', client)).toBe(false)
    expect(await account.getPlatformSession()).toBeNull()
  }
  expect(await account.getState()).toMatchObject({ status: 'credential-stored' })
  expect(await account.signOut(client)).toMatchObject({ status: 'signed-out' })
  expect(fetcher).not.toHaveBeenCalled()
})

it('only releases the Platform session for the permitted HTTPS port', async () => {
  vi.stubEnv('DSH_LOCAL_ONLY', '1')
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'api.example.com:8443')
  const origin = 'https://api.example.com'
  const standard = await fixture(origin, { platformOrigin: origin })
  const alternate = await fixture(origin + ':8443', { platformOrigin: origin + ':8443' })
  expect(await standard.getPlatformSession()).toBeNull()
  expect(await alternate.getPlatformSession()).toMatchObject({ origin: origin + ':8443' })
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'api.example.com:443')
  expect(await standard.getPlatformSession()).toMatchObject({ origin })
  expect(await alternate.getPlatformSession()).toBeNull()
})

it('authorizes notification and avatar hosts independently of the platform host', async () => {
  vi.stubEnv('DSH_LOCAL_ONLY', undefined)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'platform.deepseek.com')
  const account = await fixture('https://platform.deepseek.com')
  const client = { version: 'test', locale: 'en', timezoneOffsetSeconds: 0 }
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    code: 0, data: { biz_code: 0, biz_data: { email: '', id_profile: { name: 'User', picture: 'https://cdn.example/avatar' } } },
  }))
  expect(await account.getProfile(client)).toMatchObject({ status: 'ready', value: { avatarUrl: null } })
  expect(await account.getNotifications(client)).toBeNull()
  expect(fetcher).toHaveBeenCalledOnce()
})
