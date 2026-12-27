/** Desktop permission checks and requests for the primary application frame. */
import type { Session, WebContents } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { installMicrophonePermissions } from '../src/microphone-permissions.ts'

const access = vi.hoisted(() => ({ getMediaAccessStatus: vi.fn(() => 'granted'), askForMediaAccess: vi.fn(async () => true) }))
vi.mock('electron', () => ({ systemPreferences: access }))
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks() })
function fixture(platform: NodeJS.Platform = 'darwin') {
  vi.stubGlobal('process', { ...process, platform })
  const setPermissionCheckHandler = vi.fn<Session['setPermissionCheckHandler']>()
  const setPermissionRequestHandler = vi.fn<Session['setPermissionRequestHandler']>()
  const primary = {} as WebContents
  const current = vi.fn<() => WebContents | undefined>(() => primary)
  installMicrophonePermissions({ setPermissionCheckHandler, setPermissionRequestHandler }, current)
  return { primary, current, check: setPermissionCheckHandler.mock.calls[0]![0]!, request: setPermissionRequestHandler.mock.calls[0]![0]! }
}
it.each(['media', 'clipboard-sanitized-write'] as const)('denies %s outside the current primary application frame', (permission) => {
  const f = fixture()
  const denied = (contents: WebContents, requestingUrl: string, isMainFrame = true) => {
    expect(f.check(contents, permission, requestingUrl, { isMainFrame, mediaType: 'audio' })).toBe(false)
    const done = vi.fn()
    f.request(contents, permission, done, { isMainFrame, requestingUrl, mediaTypes: ['audio'] })
    expect(done).toHaveBeenCalledExactlyOnceWith(false)
  }
  expect(f.check(null, permission, 'dsh-app://app', { isMainFrame: true, mediaType: 'audio' })).toBe(false)
  denied({} as WebContents, 'dsh-app://app')
  denied(f.primary, 'dsh-app://app', false)
  denied(f.primary, 'https://example.com')
  denied(f.primary, 'https://app')
  denied(f.primary, 'dsh-app://shell/welcome.html')
  denied(f.primary, 'dsh-app://app:8020')
  denied(f.primary, 'dsh-app://user@app')
  denied(f.primary, 'dsh-app://:password@app')
  denied(f.primary, 'invalid')
  f.current.mockReturnValue(undefined)
  denied(f.primary, 'dsh-app://app')
  expect(access.getMediaAccessStatus).not.toHaveBeenCalled()
  expect(access.askForMediaAccess).not.toHaveBeenCalled()
})
it('allows sanitized clipboard writes from the primary application frame without microphone authorization', () => {
  const f = fixture(), done = vi.fn()
  expect(f.check(f.primary, 'clipboard-sanitized-write', 'dsh-app://app', { isMainFrame: true })).toBe(true)
  expect(f.check(f.primary, 'clipboard-sanitized-write', 'dsh-app://app/index.html', { isMainFrame: true })).toBe(false)
  f.request(f.primary, 'clipboard-sanitized-write', done, { isMainFrame: true, requestingUrl: 'dsh-app://app/index.html' })
  expect(done).toHaveBeenCalledExactlyOnceWith(true)
  expect(access.getMediaAccessStatus).not.toHaveBeenCalled()
  expect(access.askForMediaAccess).not.toHaveBeenCalled()
})
it.each(['clipboard-read', 'notifications', 'geolocation', 'usb', 'hid', 'serial', 'midi', 'openExternal'] as const)(
  'denies %s even in the primary application frame', (permission) => {
    const f = fixture(), done = vi.fn()
    expect(f.check(f.primary, permission, 'dsh-app://app', { isMainFrame: true })).toBe(false)
    expect(f.check(f.primary, permission, 'https://example.com', { isMainFrame: true })).toBe(false)
    f.request(f.primary, permission, done, { isMainFrame: true, requestingUrl: 'dsh-app://app/' })
    expect(done).toHaveBeenCalledExactlyOnceWith(false)
    expect(access.askForMediaAccess).not.toHaveBeenCalled()
  },
)
it('denies camera, mixed and unspecified media without prompting', () => {
  const f = fixture(), details = { isMainFrame: true, requestingUrl: 'dsh-app://app/' }
  expect(f.check(f.primary, 'media', 'dsh-app://app', { isMainFrame: true, mediaType: 'video' })).toBe(false)
  expect(f.check(f.primary, 'media', 'dsh-app://app', { isMainFrame: true })).toBe(false)
  for (const denied of [details, { ...details, mediaTypes: [] }, { ...details, mediaTypes: ['video'] },
    { ...details, mediaTypes: ['audio', 'video'] }]) {
    const done = vi.fn()
    f.request(f.primary, 'media', done, denied)
    expect(done).toHaveBeenCalledExactlyOnceWith(false)
  }
  expect(access.getMediaAccessStatus).not.toHaveBeenCalled()
  expect(access.askForMediaAccess).not.toHaveBeenCalled()
})
it.each(['not-determined', 'granted', 'denied', 'restricted', 'unknown'] as const)(
  'reports existing macOS microphone authorization for %s', (status) => {
    const f = fixture()
    access.getMediaAccessStatus.mockReturnValueOnce(status)
    expect(f.check(f.primary, 'media', 'dsh-app://app', { isMainFrame: true, mediaType: 'audio' })).toBe(status === 'granted')
    expect(access.getMediaAccessStatus).toHaveBeenCalledExactlyOnceWith('microphone')
    expect(access.askForMediaAccess).not.toHaveBeenCalled()
  },
)
it.each([true, false])('waits for the first macOS authorization decision: %s', async (allowed) => {
  const f = fixture(), decision = Promise.withResolvers<boolean>(), done = vi.fn()
  access.getMediaAccessStatus.mockReturnValue('not-determined')
  access.askForMediaAccess.mockReturnValueOnce(decision.promise)
  try {
    f.request(f.primary, 'media', done, { isMainFrame: true, requestingUrl: 'dsh-app://app/', mediaTypes: ['audio'] })
    expect(access.askForMediaAccess).toHaveBeenCalledExactlyOnceWith('microphone')
    expect(done).not.toHaveBeenCalled()
  } finally { decision.resolve(allowed); await decision.promise }
  expect(done).toHaveBeenCalledExactlyOnceWith(allowed)
})
it('requests macOS microphone access and reports operating-system rejection', async () => {
  const f = fixture(), done = vi.fn(), details = { isMainFrame: true, requestingUrl: 'dsh-app://app/', mediaTypes: ['audio'] }
  f.request(f.primary, 'media', done, details)
  await vi.waitFor(() => { expect(done).toHaveBeenCalledExactlyOnceWith(true) })
  expect(access.askForMediaAccess).toHaveBeenCalledExactlyOnceWith('microphone')
  done.mockClear()
  access.askForMediaAccess.mockRejectedValueOnce(new Error('permission denied'))
  f.request(f.primary, 'media', done, details)
  await vi.waitFor(() => { expect(done).toHaveBeenCalledExactlyOnceWith(false) })
})
it.each(['win32', 'linux'] as const)('leaves system authorization to Chromium on %s', (platform) => {
  const f = fixture(platform), done = vi.fn()
  expect(f.check(f.primary, 'media', 'dsh-app://app', { isMainFrame: true, mediaType: 'audio' })).toBe(true)
  f.request(f.primary, 'media', done, { isMainFrame: true, requestingUrl: 'dsh-app://app/', mediaTypes: ['audio'] })
  expect(done).toHaveBeenCalledExactlyOnceWith(true)
  expect(access.askForMediaAccess).not.toHaveBeenCalled()
})
