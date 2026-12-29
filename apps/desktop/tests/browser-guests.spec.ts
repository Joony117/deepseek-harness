/** Exercise the request listener, proxy sinkhole, and WebContents WebRTC lock on sidebar browser partitions. */
import { EventEmitter } from 'node:events'
import type { BrowserWindow, ProxyConfig, WebContents } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { DesktopBrowserGuests } from '../src/browser-guests.ts'

type RequestListener = (details: { url: string }, callback: (result: { cancel: boolean }) => void) => void
const beforeRequest = vi.hoisted(() => vi.fn<(listener: RequestListener) => void>())
const setProxy = vi.hoisted(() => vi.fn<(config: ProxyConfig) => Promise<void>>(async () => {}))
vi.mock('electron', () => ({
  app: { isPackaged: true },
  session: { fromPartition: () => ({
    setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(), setProxy, on: vi.fn(), webRequest: { onBeforeRequest: beforeRequest },
  }) },
}))

afterEach(() => {
  vi.unstubAllEnvs()
  beforeRequest.mockClear()
  setProxy.mockClear()
})

function guestRequests(localOnly?: string, allowHosts?: string) {
  vi.stubEnv('DSH_LOCAL_ONLY', localOnly)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', allowHosts)
  const guests = new DesktopBrowserGuests(() => 'http://127.0.0.1:3080/')
  guests.acquire({} as WebContents, 'workspace')
  expect(beforeRequest).toHaveBeenCalledOnce()
  const listener = beforeRequest.mock.calls[0]![0]
  return (url: string, cancel: boolean) => {
    const reply = vi.fn()
    listener({ url }, reply)
    expect(reply, url).toHaveBeenCalledExactlyOnceWith({ cancel })
  }
}

it('defaults guest pages, subresources and sockets to loopback and inert documents', () => {
  const check = guestRequests()
  for (const url of ['about:blank#lease', 'data:text/plain,local', 'blob:http://localhost/id',
    'https://localhost/', 'http://127.0.0.2:5000/', 'ws://[::1]:5000/socket']) check(url, false)
  for (const url of ['https://external.example/', 'wss://external.example/socket', 'http://localhost.external.example/',
    'dsh-app://app/', 'file:///local', 'malformed']) check(url, true)
})

it('checks each guest destination against its host pattern and effective port', () => {
  const check = guestRequests('1', '*.example.com api.example.org:443 api.example.net:8443')
  for (const url of ['https://www.example.com/', 'https://api.example.org/', 'wss://api.example.org/',
    'https://api.example.net:8443/']) check(url, false)
  for (const url of ['https://example.com/', 'https://external.example/', 'http://api.example.org/',
    'https://api.example.net:443/']) check(url, true)
})

it.each(['1', ' OFF '])('blocks credentials and the app Host even with exceptions in mode %s', (mode) => {
  const check = guestRequests(mode, 'localhost:3080 trusted.example')
  check('https://external.example/', mode === '1')
  for (const url of ['https://user:pass@trusted.example/', 'http://user@localhost:5000/', 'http://localhost:3080/',
    'ws://127.0.0.1:3080/', 'http://127.0.0.2:3080/', 'http://[::1]:3080/', 'http://localhost.:3080/']) check(url, true)
})

it('installs a sinkhole proxy on guest partitions and disables non-proxied WebRTC UDP on guest WebContents', async () => {
  vi.stubEnv('DSH_LOCAL_ONLY', undefined)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', '*.example.com api.example.net:8443')
  const guests = new DesktopBrowserGuests(() => 'http://127.0.0.1:3080/')
  const owner = new EventEmitter() as unknown as WebContents
  const reservation = guests.acquire(owner, 'workspace')
  await guests.whenSessionReady(reservation.partition)
  expect(setProxy).toHaveBeenCalledExactlyOnceWith({
    mode: 'fixed_servers',
    proxyRules: 'http=127.0.0.1:0;https=127.0.0.1:0;socks=127.0.0.1:0',
    proxyBypassRules: '<-loopback>;127.0.0.0/8;localhost;*.localhost;[::1];*.example.com;api.example.net:8443',
  })
  guests.bind({ webContents: owner } as BrowserWindow, () => () => {})
  const guest = Object.assign(new EventEmitter(), {
    setWebRTCIPHandlingPolicy: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    getURL: () => `about:blank#${reservation.lease}`,
    close: vi.fn(),
  })
  ;(owner as unknown as EventEmitter).emit('did-attach-webview', {}, guest)
  expect(guest.setWebRTCIPHandlingPolicy).toHaveBeenCalledExactlyOnceWith('disable_non_proxied_udp')

  setProxy.mockClear()
  beforeRequest.mockClear()
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  const openGuests = new DesktopBrowserGuests(() => 'http://127.0.0.1:3080/')
  const openOwner = new EventEmitter() as unknown as WebContents
  openGuests.acquire(openOwner, 'workspace')
  expect(setProxy).not.toHaveBeenCalled()
  openGuests.bind({ webContents: openOwner } as BrowserWindow, () => () => {})
  const openGuest = Object.assign(new EventEmitter(), {
    setWebRTCIPHandlingPolicy: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    getURL: () => 'about:blank#x',
    close: vi.fn(),
  })
  ;(openOwner as unknown as EventEmitter).emit('did-attach-webview', {}, openGuest)
  expect(openGuest.setWebRTCIPHandlingPolicy).not.toHaveBeenCalled()
})
