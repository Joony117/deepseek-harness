import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountClientMetadata } from '@deepseek-ai/dsh-deepseek-account/types'
import {
  DesktopMandatoryUpdatePolicy, desktopPolicyPage, desktopStartupPolicy, resolveDesktopPolicyConfig, type DesktopPolicyState,
} from '../src/mandatory-update-policy.ts'
import { desktopRemotePolicyEnabled } from '../src/network-policy.ts'

const identity = { platform: 'win32', arch: 'x64', channel: 'nightly', bundledDshVersion: '0.1.5-rc.1' } as const
const client: AccountClientMetadata = { version: '1.2.3', locale: 'zh-CN', timezoneOffsetSeconds: 28_800 }
const force = { code: 40005, data: { show_content: { title: '<b>Update</b>', detail: 'Required upgrade' },
  desktop_app_link: 'https://downloads.example.com/desktop?os=win' } }
const deployment = { origin: 'https://policy.example.com', allowedPageOrigins: ['https://downloads.example.com'],
  intervalMs: 10_000, timeoutMs: 1_000, maxBackoffMs: 80_000, jitter: 0 }
const testDeployment = { ...deployment, authentication: 'feishu-test', allowedAuthOrigins: ['https://login.example.com'] }
const idle = { blocking: false, checking: false }
const instances: DesktopMandatoryUpdatePolicy[] = []

function fixture(authentication: 'anonymous' | 'feishu-test' = 'anonymous') {
  const config = resolveDesktopPolicyConfig(authentication === 'feishu-test' ? testDeployment : deployment)!
  const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(force))
  const publish = vi.fn<(state: DesktopPolicyState) => void>()
  const policy = new DesktopMandatoryUpdatePolicy(config, identity, publish, request, () => client)
  instances.push(policy)
  return { policy, request, publish }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  vi.stubEnv('DSH_DESKTOP_ALLOW_REMOTE_POLICY', '1')
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(Response.json(force)))
})
afterEach(async () => {
  await Promise.all(instances.splice(0).map(policy => policy.dispose()))
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('mandatory update policy', () => {
  it.each(['1', 'true'])('ignores packaged and development policies even with remote opt-in %s', (flag) => {
    const env = { DSH_LOCAL_ONLY: '0', DSH_DESKTOP_ALLOW_REMOTE_POLICY: flag,
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify(testDeployment) }
    expect(desktopRemotePolicyEnabled(env)).toBe(false)
    expect(desktopStartupPolicy({ dshMandatoryUpdatePolicy: deployment }, true, env)).toBeUndefined()
    expect(desktopStartupPolicy({ dshMandatoryUpdatePolicy: {} }, true, env)).toBeUndefined()
    expect(desktopStartupPolicy({}, false, env)).toBeUndefined()
    expect(desktopStartupPolicy({}, false, { ...env, DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: '{broken' })).toBeUndefined()
  })

  it.each(['anonymous', 'feishu-test'] as const)('never requests, schedules or publishes a block in %s mode', async (authentication) => {
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    const interval = vi.spyOn(globalThis, 'setInterval')
    const { policy, request, publish } = fixture(authentication)
    expect(policy.state).toEqual(idle)
    for (const [scenario, manual] of [
      ['launch', false], ['foreground', false], ['resume', false], ['foreground-or-resume', false], ['periodic', false],
      ['manual', true], ['channel-change', true], ['login-return', false], ['login-return', true],
    ] as const) {
      const pending = policy.check(scenario, manual)
      expect(policy.state).toEqual(idle)
      await expect(pending).resolves.toEqual(idle)
      expect(policy.state).toEqual(idle)
      expect(vi.getTimerCount()).toBe(0)
    }
    await vi.advanceTimersByTimeAsync(2 * deployment.maxBackoffMs)
    expect(timeout).not.toHaveBeenCalled()
    expect(interval).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
    expect(policy.state).toEqual(idle)
  })

  it('keeps concurrent launch and manual checks idle with the default transport', async () => {
    const publish = vi.fn()
    const policy = new DesktopMandatoryUpdatePolicy(resolveDesktopPolicyConfig(deployment)!, identity, publish, undefined, () => client)
    instances.push(policy)
    const checks = [policy.check('launch'), policy.check('manual', true)]
    expect(policy.state).toEqual(idle)
    await expect(Promise.all(checks)).resolves.toEqual([idle, idle])
    expect(fetch).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('accepts native Windows ARM64 clients and keeps Linux ARM64 unsupported', async () => {
    const request = vi.fn<typeof fetch>()
    const config = resolveDesktopPolicyConfig({ ...deployment, authentication: 'anonymous' })!
    const arm = { ...identity, arch: 'arm64' as const }
    const policy = new DesktopMandatoryUpdatePolicy(config, arm, () => {}, request, () => client)
    instances.push(policy)
    await expect(policy.check('launch')).resolves.toEqual(idle)
    expect(request).not.toHaveBeenCalled()
    expect(() => new DesktopMandatoryUpdatePolicy(config, { ...arm, platform: 'linux' }, () => {}, request, () => client))
      .toThrow(/invalid installed client identity/u)
  })

  it('rejects invalid installed client and bundled versions at construction', () => {
    const config = resolveDesktopPolicyConfig(deployment)!
    expect(() => new DesktopMandatoryUpdatePolicy(config, identity, vi.fn(), fetch, () => ({ ...client, version: 'invalid' })))
      .toThrow(/invalid installed client identity/u)
    expect(() => new DesktopMandatoryUpdatePolicy(config, { ...identity, bundledDshVersion: 'invalid' }, vi.fn(), fetch, () => client))
      .toThrow(/invalid installed client identity/u)
  })

  it('rejects checks after disposal without starting a request or timer', async () => {
    const { policy, request, publish } = fixture()
    await policy.dispose()
    await expect(policy.check('manual', true)).rejects.toThrow('disposed')
    await expect(policy.check('launch')).rejects.toThrow('disposed')
    expect(request).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not start network work if disposed before the request microtask', async () => {
    const { policy, request } = fixture()
    const pending = policy.check('launch')
    await policy.dispose()
    await pending
    expect(request).not.toHaveBeenCalled()
  })
})

describe('policy deployment and page validation', () => {
  it('requires validated login origins only for test authentication', () => {
    expect(() => resolveDesktopPolicyConfig({ ...deployment, authentication: 'feishu-test' })).toThrow('allowedAuthOrigins')
    expect(() => resolveDesktopPolicyConfig({ ...deployment, allowedAuthOrigins: ['https://login.example.com'] })).toThrow('anonymous')
    expect(() => resolveDesktopPolicyConfig({ ...deployment, authentication: 'feishu-test',
      allowedAuthOrigins: ['https://login.example.com/path'] })).toThrow('HTTPS origin')
    expect(resolveDesktopPolicyConfig({ ...deployment, authentication: 'feishu-test',
      allowedAuthOrigins: ['https://login.example.com'] })?.allowedAuthOrigins).toEqual(['https://login.example.com'])
  })

  it('requires explicit production origins and confines HTTP to an explicit local policy fixture', () => {
    expect(resolveDesktopPolicyConfig(undefined)).toBeUndefined()
    expect(() => resolveDesktopPolicyConfig({ ...deployment, origin: 'http://127.0.0.1:19001' })).toThrow('HTTPS')
    expect(resolveDesktopPolicyConfig({ ...deployment, origin: 'http://127.0.0.1:19001' }, true)!.origin).toBe('http://127.0.0.1:19001')
    expect(() => resolveDesktopPolicyConfig({ ...deployment, origin: 'http://example.com' }, true)).toThrow('HTTPS')
  })

  it('preserves the path and query of a page on an allowed HTTPS origin', () => {
    const page = force.data.desktop_app_link
    expect(desktopPolicyPage(page, deployment.allowedPageOrigins)).toBe(page)
  })

  it.each(['https://user:pass@downloads.example.com/x', 'https://downloads.example.com.evil.test', 'file:///a.exe',
    'javascript:alert(1)', 'http://downloads.example.com', 'https://downloads.example.com:9443'])('rejects a disallowed page: %s', (url) => {
    expect(desktopPolicyPage(url, deployment.allowedPageOrigins)).toBeUndefined()
  })

  it.each([{ intervalMs: 0 }, { timeoutMs: 1.5 }, { maxBackoffMs: 1000 }, { jitter: 2 }, { allowedPageOrigins: [] },
    { origin: 'https://example.com/path' }, { authentication: 'feishu' },
    { authentication: 'feishu-test', origin: 'http://127.0.0.1:9000' }])('rejects invalid deployment input: %j', (change) => {
    expect(() => resolveDesktopPolicyConfig({ ...deployment, ...change })).toThrow()
  })
})
