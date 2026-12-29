/**
 * REAL-composition coverage: a test-only cordis.yml booted through the
 * vendored Loader mounts the webserver and frontend-static rows, and every
 * assertion observes the served HTTP surface — asset serving, explicit index
 * entry points with index taps, 404 misses, traversal rejection, 405 on non-
 * GET/HEAD, and seat release on fiber disposal (HMR safety).
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as Token from '@deepseek-ai/dsh-host-authentication-token'
import { BrowserAuth } from '@deepseek-ai/dsh-host-authentication-token/src/browser-auth.ts'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import HttpServer from '@deepseek-ai/dsh-host-webserver'
import * as FrontendStatic from '../src/index.ts'

const heldIndex = vi.hoisted(() => ({
  path: undefined as string | undefined,
  entered: undefined as (() => void) | undefined,
  release: undefined as Promise<undefined> | undefined,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...original,
    readFile: async (...args: Parameters<typeof original.readFile>) => {
      if (args[0] === heldIndex.path) {
        heldIndex.entered?.()
        await heldIndex.release
      }
      return original.readFile(...args)
    },
  }
})

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  vi.unstubAllEnvs()
  heldIndex.path = undefined
  heldIndex.entered = undefined
  heldIndex.release = undefined
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** Write a dist fixture and the authenticated Web rows, then boot them through the real Loader. */
async function loadComposition(): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-frontend-static-'))
  const dist = join(root, 'dist')
  await mkdir(dist)
  const distIndex = join(dist, 'index.html')
  await writeFile(distIndex, '<head></head><body>shell</body>')
  await writeFile(join(dist, 'app.js'), 'export {}')
  await writeFile(join(dist, 'app.css'), 'body {}')
  await writeFile(join(dist, 'preview.html'), '<body>preview</body>')
  await writeFile(join(dist, 'blob.bin'), 'BLOB')
  await writeFile(join(dist, 'manifest.webmanifest'), '{}')
  await writeFile(join(dist, 'icon-192.png'), 'PNG')
  await mkdir(join(dist, 'empty'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-credentials-local'",
    '  config:',
    `    path: '${join(root, '.credentials.yaml')}'`,
    '    watch: false',
    "- name: '@deepseek-ai/dsh-host-webserver'",
    '  config:',
    "    host: '127.0.0.1'",
    '    port: 0',
    "- name: '@deepseek-ai/dsh-client-connection'",
    "- name: '@deepseek-ai/dsh-host-authentication-token'",
    '- id: frontend',
    "  name: '@deepseek-ai/dsh-host-frontend-static'",
    '  config:',
    `    distIndex: '${distIndex}'`,
    '',
  ].join('\n'))

  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-credentials-local', LocalCredentials],
    ['@deepseek-ai/dsh-host-webserver', HttpServer],
    ['@deepseek-ai/dsh-client-connection', Connection],
    ['@deepseek-ai/dsh-host-authentication-token', Token],
    ['@deepseek-ai/dsh-host-frontend-static', FrontendStatic],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  return context
}

function expectStaticHeaders(headers: Headers): void {
  expect(headers.get('x-content-type-options')).toBe('nosniff')
  expect(headers.get('referrer-policy')).toBe('no-referrer')
}

/** GET (by default) one path against the running server. */
async function request(
  port: number | undefined,
  path: string,
  init?: RequestInit,
): Promise<{ status: number; headers: Headers; type: string | null; body: string }> {
  if (port === undefined) throw new Error('frontend-static test: the listener has not bound a port')
  const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, init)
  return {
    status: response.status,
    headers: response.headers,
    type: response.headers.get('content-type'),
    body: await response.text(),
  }
}

describe('real Loader composition', () => {
  it('keeps boot scripts, local assets and loopback connections available under the default HTML policy', async () => {
    vi.stubEnv('DSH_LOCAL_ONLY', undefined)
    vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
    const loaded = await loadComposition()
    const reader = loaded.connection.createPeer({ principal: { kind: 'owner' } })
    loaded.connection.authentication.register({ authenticate: () => reader })
    loaded.on('webserver/index-inject', (rows) => { rows.push({ kind: 'global', name: '__DSH_BOOT__', value: { local: true } }) })
    const port = loaded.webServer.port
    const index = await request(port, '/')
    expect(index.status).toBe(200)
    expect(index.body).toContain('globalThis["__DSH_BOOT__"] = {"local":true}')
    const policy = index.headers.get('content-security-policy')
    expect(policy?.split('; ')).toEqual([
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
      "style-src 'self' 'unsafe-inline' blob:",
      "font-src 'self' data:",
      "worker-src 'self' blob:",
      "frame-src 'self' blob: http://127.0.0.1:* http://localhost:*",
      "img-src 'self' data: blob: http://127.0.0.1:* http://localhost:*",
      "media-src 'self' data: blob: http://127.0.0.1:* http://localhost:*",
      "connect-src 'self' data: blob: http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*",
      "object-src 'none'",
      "frame-ancestors 'self'",
      "base-uri 'self'",
      "form-action 'self'",
    ])
    const preview = await request(port, '/preview.html')
    expect(preview.headers.get('content-security-policy')).toBe(policy)
    const cached = await request(port, '/preview.html', { headers: { 'if-none-match': preview.headers.get('etag')! } })
    expect(cached.status).toBe(304)
    expect(cached.headers.get('content-security-policy')).toBe(policy)
    for (const path of ['/index.html', '/preview.html']) {
      expect((await request(port, path, { method: 'HEAD' })).headers.get('content-security-policy')).toBe(policy)
    }
    expect((await request(port, '/app.js')).headers.has('content-security-policy')).toBe(false)
  })

  it('restricts CSP exceptions to valid exact hosts, wildcard subdomains and ports', async () => {
    vi.stubEnv('DSH_LOCAL_ONLY', 'unknown')
    vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', [
      'Images.Example, *.example.com\nimages.example api.example.com:8443',
      '* https: bad; /x user@host "quoted" \'unsafe-inline\' [::1] [::1]:8443',
      'api.invalid:443; bad.invalid:123456 wrong.invalid:* empty.invalid: bad.*.invalid',
    ].join(' '))
    const loaded = await loadComposition()
    const html = await request(loaded.webServer.port, '/preview.html')
    const policy = html.headers.get('content-security-policy')
    expect(policy).not.toContain('[::1]')
    const directives = policy?.split('; ') ?? []
    const loopback = 'http://127.0.0.1:* http://localhost:*'
    const remote = 'http://images.example:* https://images.example:* http://*.example.com:* https://*.example.com:*'
      + ' http://api.example.com:8443 https://api.example.com:8443'
    const sockets = 'ws://images.example:* wss://images.example:* ws://*.example.com:* wss://*.example.com:*'
      + ' ws://api.example.com:8443 wss://api.example.com:8443'
    expect(directives).toContain(`frame-src 'self' blob: ${loopback}`)
    expect(directives.filter(d => d.includes('example'))).toEqual([
      `img-src 'self' data: blob: ${loopback} ${remote}`,
      `media-src 'self' data: blob: ${loopback} ${remote}`,
      `connect-src 'self' data: blob: ${loopback} ws://127.0.0.1:* ws://localhost:* ${remote} ${sockets}`,
    ])
    expect(directives).toHaveLength(13)
  })

  it.each(['0', 'false', 'off', ' OFF ', ' False '])('omits local-only restrictions when explicitly disabled with %s', async (mode) => {
    vi.stubEnv('DSH_LOCAL_ONLY', mode)
    const loaded = await loadComposition()
    const reader = loaded.connection.createPeer({ principal: { kind: 'owner' } })
    const index = await loaded.webServer.readResource(new Request('http://reader.invalid/'), reader)
    expect(index.headers.has('content-security-policy')).toBe(false)
    expectStaticHeaders(index.headers)
    await index.text()
    const preview = await request(loaded.webServer.port, '/preview.html')
    expect(preview.headers.has('content-security-policy')).toBe(false)
  })

  it('serves explicit index entries and files while preserving HTTP error semantics', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const unloaded = [...loaded.loader.entries()]
      .filter(entry => entry.fiber === undefined && !entry.disabled)
      .map(entry => entry.options.name)
    expect(unloaded).toEqual([])
    const server = loaded.webServer
    const port = server.port
    const auth = await BrowserAuth.create(loaded[Context.root], loaded.credentials, 30)
    const launchUrl = new URL(auth.authenticatedUrl(`http://127.0.0.1:${String(port)}`))
    const exchange = await fetch(launchUrl, { redirect: 'manual' })
    expect(exchange.status).toBe(303)
    expect(exchange.headers.get('location')).toBe('./')
    const setCookie = exchange.headers.get('set-cookie')
    if (setCookie === null) throw new Error('authenticated frontend did not set a cookie')
    const cookie = setCookie.split(';', 1)[0]!
    const authenticated = (init?: RequestInit): RequestInit => {
      const headers = new Headers(init?.headers)
      headers.set('cookie', cookie)
      return { ...init, headers }
    }

    expect(await request(port, '/')).toMatchObject({
      status: 401,
      type: null,
      body: 'unauthorized',
    })

    // Real assets with their MIME types; a live rebuild is served on the next read.
    const script = await request(port, '/app.js')
    expect(script).toMatchObject({ status: 200, type: 'text/javascript; charset=utf-8', body: 'export {}' })
    expectStaticHeaders(script.headers)
    const style = await request(port, '/app.css')
    expect(style).toMatchObject({ status: 200, type: 'text/css; charset=utf-8', body: 'body {}' })
    expectStaticHeaders(style.headers)
    expect(await request(port, '/manifest.webmanifest')).toMatchObject({
      status: 200,
      type: 'application/manifest+json',
      body: '{}',
    })
    // The install icons are images; a launcher must not receive them as octet-stream.
    expect(await request(port, '/icon-192.png')).toMatchObject({ status: 200, type: 'image/png', body: 'PNG' })
    const scriptHead = await request(port, '/app.js', { method: 'HEAD' })
    expect(scriptHead).toMatchObject({ status: 200, type: script.type, body: '' })
    expectStaticHeaders(scriptHead.headers)
    expect(scriptHead.headers.get('etag')).toBe(script.headers.get('etag'))
    expect(scriptHead.headers.get('cache-control')).toBe('no-cache')
    await writeFile(join(root!, 'dist', 'app.js'), 'export const rebuilt = true')
    expect(await request(port, '/app.js')).toMatchObject({ status: 200, body: 'export const rebuilt = true' })

    // Unknown extension ships as octet-stream.
    expect(await request(port, '/blob.bin')).toMatchObject({ status: 200, type: 'application/octet-stream', body: 'BLOB' })

    // Only the root and index path render index.html through registered taps.
    const untap = server.tapIndex(html => html.replace('<head>', '<head><script>window.__T__=1</script>'))
    // A plugin row stands in for the Host's plugin-resource rows: the base the
    // shell inserts must precede it, not merely exist.
    const renderedFor: Connection.PeerScope[] = []
    const offRows = loaded.on('webserver/index-inject', (rows, peer) => {
      renderedFor.push(peer)
      rows.push({ kind: 'script-preload', src: 'plugins/boot.js' })
    })
    expect((await request(port, '/index.html?token=ordinary-query')).status).toBe(401)
    for (const path of ['/', '/index.html', '/?view=test', '/index.html?token=ordinary-query']) {
      const got = await request(port, path, authenticated())
      expect(got.status).toBe(200)
      expect(got.type).toBe('text/html; charset=utf-8')
      expectStaticHeaders(got.headers)
      expect(got.body).toContain('__T__')
      expect(got.body).toContain('shell')
      // The served document carries the entry-directory base exactly once, and
      // it precedes every injected row and tap markup, so the shell's
      // app-owned routes and the Host's resource rows resolve under one mount.
      expect(got.body.match(/<base\b/g)).toHaveLength(1)
      const base = got.body.indexOf('<base href="./">')
      expect(base).toBeLessThan(got.body.indexOf('<link rel="preload" as="script" href="plugins/boot.js">'))
      expect(base).toBeLessThan(got.body.indexOf('<script>window.__T__=1</script>'))
    }
    // Default-token requests render for the Peer owned by the token provider.
    const admission = loaded.connection.authentication.authenticate({ headers: { host: `127.0.0.1:${String(port)}`, cookie } })
    if ('rejection' in admission) throw new Error('token provider refused its issued Cookie')
    expect(admission.peer).not.toBe(loaded.connection.browserPeer)
    expect(renderedFor).toEqual([admission.peer, admission.peer, admission.peer, admission.peer])
    offRows()
    const indexHead = await request(port, '/', authenticated({ method: 'HEAD' }))
    expect(indexHead).toMatchObject({ status: 200, type: 'text/html; charset=utf-8', body: '' })
    expectStaticHeaders(indexHead.headers)
    untap()
    expect((await request(port, '/', authenticated())).body).not.toContain('__T__')

    // A missing configured index follows the same empty-404 contract for both
    // of its public entry paths and for both supported methods.
    await rm(join(root!, 'dist', 'index.html'))
    for (const path of ['/', '/index.html']) {
      for (const method of ['GET', 'HEAD']) {
        const missing = await request(port, path, authenticated({ method }))
        expect(missing).toMatchObject({ status: 404, type: null, body: '' })
        expectStaticHeaders(missing.headers)
      }
    }

    // Ordinary unknown paths and static-resource misses are empty 404s for
    // both GET and HEAD; neither class can be mistaken for the HTML shell.
    const ordinaryMisses = ['/no/such/route', '/empty', '/app.js/child']
    const assetMisses = [
      '/missing.js',
      '/missing.css',
      '/missing.mjs',
      '/missing.js.map',
      '/missing.webmanifest',
      '/missing.manifest',
    ]
    for (const path of [...ordinaryMisses, ...assetMisses]) {
      for (const method of ['GET', 'HEAD']) {
        const missing = await request(port, path, { method })
        expect(missing).toMatchObject({ status: 404, type: null, body: '' })
        expectStaticHeaders(missing.headers)
      }
    }
    expect(await request(port, '/api/no/such/route', authenticated())).toMatchObject({
      status: 404,
      type: 'text/plain;charset=UTF-8',
      body: 'not found',
    })

    // Traversal outside the dist root is 403, non-GET/HEAD is 405, and a
    // malformed filesystem target still reaches the webserver's 400 guard.
    const traversal = await request(port, '/..%2f..%2fetc%2fpasswd')
    expect(traversal).toMatchObject({ status: 403, type: null, body: '' })
    expectStaticHeaders(traversal.headers)
    expect((await request(port, '/app.js', { method: 'POST' })).status).toBe(405)
    expect((await request(port, '/bad%00path')).status).toBe(400)

    // HMR safety: disposing the frontend row releases the fallback seat (the
    // unclaimed webserver answers 404) and the seat is claimable again.
    const frontendEntry = [...loaded.loader.entries()].find(e => e.options.id === 'frontend')
    expect(frontendEntry).toBeDefined()
    await frontendEntry!.fiber?.dispose()
    expect((await request(port, '/no/such/route')).status).toBe(404)
    expect(() => server.registerFallback(() => {})).not.toThrow()
  })

  it('uses centralized HTTP admission while public files and in-process reads stay independent', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const reader = loaded.connection.createPeer({ principal: { kind: 'owner' } })
    let attempts = 0
    loaded.connection.authentication.register({ authenticate() {
      attempts++
      return undefined
    } })
    for (const path of ['/app.js', '/preview.html', '/missing.js', '/..%2f..%2foutside']) await request(loaded.webServer.port, path)
    expect(attempts).toBe(0)
    const inProcess = await loaded.webServer.readResource(new Request('http://reader.invalid/'), reader)
    await inProcess.text()
    expect(attempts).toBe(0)
    expect((await request(loaded.webServer.port, '/')).status).toBe(401)
    expect(attempts).toBe(1)
    expect((await request(loaded.webServer.port, '/index.html', { method: 'HEAD' })).status).toBe(401)
    expect(attempts).toBe(2)
  })

  it('renders each HTTP index for the Peer returned by page admission', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const reader = loaded.connection.createPeer({ principal: { kind: 'owner' }, interactions: 'none' })
    expect(reader).not.toBe(loaded.connection.browserPeer)
    let attempts = 0
    const unregister = loaded.connection.authentication.register({
      authenticate(input) {
        attempts++
        const value = input.headers instanceof Headers ? input.headers.get('x-reader') : input.headers['x-reader']
        return value === 'external' ? reader : undefined
      },
    })
    const renderedFor: Connection.PeerScope[] = []
    loaded.on('webserver/index-inject', (rows, peer) => {
      renderedFor.push(peer)
      rows.push({ kind: 'global', name: '__READER__', value: peer === reader })
    })
    for (const path of ['/', '/index.html']) {
      const response = await request(loaded.webServer.port, path, { headers: { 'x-reader': 'external' } })
      expect(response.status).toBe(200)
      expect(response.body).toContain('globalThis["__READER__"] = true')
    }
    expect(renderedFor).toEqual([reader, reader])
    expect(attempts).toBe(2)
    await unregister()
    expect((await request(loaded.webServer.port, '/', { headers: { 'x-reader': 'external' } })).status).toBe(401)
  })

  it('reports unavailable authentication without rendering the index', async () => {
    const loaded = await loadComposition()
    loaded.connection.authentication.register({ authenticate() { throw new Error('provider unavailable') } })
    const rendered = vi.fn()
    loaded.on('webserver/index-inject', rendered)
    for (const path of ['/', '/index.html']) {
      expect(await request(loaded.webServer.port, path)).toMatchObject({ status: 503, body: 'authentication unavailable' })
      expect(await request(loaded.webServer.port, path, { method: 'HEAD' })).toMatchObject({ status: 503, body: '' })
    }
    expect(rendered).not.toHaveBeenCalled()
  })

  it.each(['request', 'peer'] as const)('does not inject an index after its %s ends during file reading', { timeout: 60_000 }, async (ended) => {
    const loaded = await loadComposition()
    const reader = loaded.connection.createPeer({ principal: { kind: 'owner' } })
    const controller = new AbortController()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    heldIndex.path = join(root!, 'dist', 'index.html')
    heldIndex.entered = () => { entered.resolve(undefined) }
    heldIndex.release = release.promise
    const renderedFor: Connection.PeerScope[] = []
    loaded.on('webserver/index-inject', (_rows, peer) => { renderedFor.push(peer) })
    const result = loaded.webServer.readResource(new Request('http://reader.invalid/', { signal: controller.signal }), reader)
    const outcome = result.then(() => 'served', () => 'cancelled')
    try {
      await entered.promise
      if (ended === 'request') controller.abort()
      else await reader.dispose()
      release.resolve(undefined)
      expect(await outcome).toBe('cancelled')
      expect(renderedFor).toEqual([])
    } finally {
      release.resolve(undefined)
      await outcome
    }
  })

  it('answers in-process reads for the given Peer without browser authentication', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const server = loaded.webServer
    const reader = loaded.connection.createPeer({ principal: { kind: 'owner' } })
    const read = (path: string, init?: RequestInit) => server.readResource(new Request(`http://reader.invalid${path}`, init), reader)
    const renderedFor: Connection.PeerScope[] = []
    loaded.on('webserver/index-inject', (rows, peer) => {
      renderedFor.push(peer)
      rows.push({ kind: 'global', name: '__READER__', value: peer === reader })
    })

    // The index renders for the reader's Peer with no cookie or token, and
    // keeps the entry-directory base ahead of the injected rows.
    for (const path of ['/', '/index.html']) {
      const index = await read(path)
      expect(index.status).toBe(200)
      expect(index.headers.get('content-type')).toBe('text/html; charset=utf-8')
      const html = await index.text()
      expect(html).toContain('globalThis["__READER__"] = true')
      expect(html.indexOf('<base href="./">')).toBeLessThan(html.indexOf('__READER__'))
      expect(html).toContain('shell')
    }
    expect(renderedFor).toEqual([reader, reader])
    const head = await read('/', { method: 'HEAD' })
    expect({ status: head.status, type: head.headers.get('content-type'), body: await head.text() })
      .toEqual({ status: 200, type: 'text/html; charset=utf-8', body: '' })

    // Assets, misses, traversal, and methods keep the HTTP semantics.
    const asset = await read('/app.js')
    expect({ status: asset.status, type: asset.headers.get('content-type'), body: await asset.text() })
      .toEqual({ status: 200, type: 'text/javascript; charset=utf-8', body: 'export {}' })
    const missing = await read('/missing.js')
    expect(missing.status).toBe(404)
    expectStaticHeaders(missing.headers)
    const traversal = await read('/..%2f..%2fetc%2fpasswd')
    expect(traversal.status).toBe(403)
    expectStaticHeaders(traversal.headers)
    expect((await read('/app.js', { method: 'POST', body: 'x' })).status).toBe(405)
    await expect(read('/bad%00path')).rejects.toThrow()
    await rm(join(root!, 'dist', 'index.html'))
    const missingIndex = await read('/')
    expect(missingIndex.status).toBe(404)
    expectStaticHeaders(missingIndex.headers)
  })

  it('lets browsers revalidate every file except the index', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const base = `http://127.0.0.1:${String(loaded.webServer.port)}`
    const first = await fetch(`${base}/app.js`)
    const etag = first.headers.get('etag')
    if (etag === null) throw new Error('a dist file carried no ETag')
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/)
    expect(first.headers.get('cache-control')).toBe('no-cache')
    expectStaticHeaders(first.headers)
    expect(await first.text()).toBe('export {}')

    const revalidated = await fetch(`${base}/app.js`, { headers: { 'if-none-match': etag } })
    expect([revalidated.status, revalidated.headers.get('etag'), revalidated.headers.get('cache-control')]).toEqual([304, etag, 'no-cache'])
    expectStaticHeaders(revalidated.headers)
    expect(await revalidated.text()).toBe('')
    // An in-process read revalidates the same way.
    const reader = loaded.connection.createPeer({ principal: { kind: 'owner' } })
    const read = await loaded.webServer.readResource(new Request(`${base}/app.js`, { headers: { 'if-none-match': etag } }), reader)
    expect(read.status).toBe(304)
    expectStaticHeaders(read.headers)
    expect(read.body).toBeNull()

    // New content under the same name changes the ETag, so the stale copy is replaced.
    await writeFile(join(root!, 'dist', 'app.js'), 'export const rebuilt = true')
    const rebuilt = await fetch(`${base}/app.js`, { headers: { 'if-none-match': etag } })
    expect(rebuilt.status).toBe(200)
    expect(rebuilt.headers.get('etag')).not.toBe(etag)
    expect(await rebuilt.text()).toBe('export const rebuilt = true')

    // Only the rendered index carries no cache headers; another HTML file revalidates.
    const html = await fetch(`${base}/preview.html`)
    expect([html.status, html.headers.get('cache-control')]).toEqual([200, 'no-cache'])
    expect(html.headers.get('etag')).toMatch(/^W\//)
    expect(await html.text()).toBe('<body>preview</body>')
    const index = await loaded.webServer.readResource(new Request(`${base}/`), reader)
    expect([index.status, index.headers.get('cache-control'), index.headers.get('etag')]).toEqual([200, null, null])
    expectStaticHeaders(index.headers)
  })
})
