import OTel from '@deepseek-ai/dsh-otel'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { recordFeedback } from '@deepseek-ai/dsh-command-feedback'
import { Context } from '@deepseek-ai/cordis'
import { type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import OpenTelemetrySessionBackend, { SessionTelemetryMode } from '../src/index.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const seen: string[] = []
const captures: string[] = []
const servers: Server[] = []
let proxyUrl: string
let collectorUrl: string
let home: string
let previousHome: string | undefined

async function listen(server: Server): Promise<string> {
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture server has no port')
  return `http://127.0.0.1:${address.port}`
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'dsh-otel-egress-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const proxy = createServer((request, response) => {
    seen.push(request.url ?? '')
    request.resume()
    response.writeHead(403).end('fake-proxy')
  })
  proxy.on('connect', (request, socket) => {
    seen.push(request.url ?? '')
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
  })
  proxyUrl = await listen(proxy)
  const loopbackUrl = await listen(createServer((request, response) => {
    captures.push(request.url ?? '')
    request.resume()
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  }))
  collectorUrl = loopbackUrl.replace('127.0.0.1', 'otel-direct.invalid')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

afterAll(async () => {
  try {
    await Promise.all(servers.map(server => new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) resolve()
        else reject(error)
      })
      server.closeAllConnections()
    })))
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})

/** The launch environment of a user who exported one proxy for both schemes. */
function proxyEnv(bypass: boolean): { get(name: string): { value: string } | undefined } {
  return { get(name) {
    if (name === 'DSH_LOCAL_ONLY') return { value: '0' }
    if (bypass && name === 'NO_PROXY') return { value: new URL(collectorUrl).hostname }
    if (name === 'HTTP_PROXY' || name === 'HTTPS_PROXY') return { value: proxyUrl }
    return undefined
  } }
}

describe.each([true, false])('session-telemetry-otel egress with collector bypass=%s', (bypass) => {
  it.each(['mock', 'deepseek-official', 'unknown-provider', undefined])(
    'sends no feedback for provider %s through the proxy or directly',
    async (provider) => {
      seen.length = 0
      captures.length = 0
      vi.stubEnv('DSH_LOCAL_ONLY', '0')
      const disposeProxy = await installProxyFromEnvironment(proxyEnv(bypass), () => undefined)
      const ctx = new Context()
      try {
        await ctx.plugin(OTel)
        await ctx.plugin(SessionStore)
        await ctx.plugin(MemorySessionDataService)
        const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
        const reporter = vi.spyOn(OTel.prototype, 'createSessionLogReporter')
        const lookup = vi.fn()
        const fiber = await ctx.plugin(OpenTelemetrySessionBackend, {
          mode: SessionTelemetryMode.FEEDBACK_ONLY,
          exporter: {
            url: `${collectorUrl}/v1/logs`,
            timeoutMillis: 1_000,
            // Resolve only the SDK's collector connection, not the global fetch dispatcher.
            httpAgentOptions: {
              lookup: (_host, options, callback) => {
                lookup()
                if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }])
                else callback(null, '127.0.0.1', 4)
              },
            },
          },
          processor: { scheduledDelayMillis: 60_000 },
        })
        const session = await createLiveSession(ctx, { id: brandString<SessionId>('egress'), meta: { cwd: home } })
        if (provider !== undefined) {
          session.append('request/header', { header: { config: { provider, model: 'm' } }, reason: 'initial' })
        }
        session.append('turn/start', { turn: 1 })
        recordFeedback(session, { text: 'explicit egress feedback' })
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        expect(ctx.sessionTelemetry.sharing).toBe('disabled')
        await expect(ctx.sessionTelemetry.shutdown()).resolves.toBeUndefined()
        await fiber.dispose()

        expect(reporter).not.toHaveBeenCalled()
        expect(lookup).not.toHaveBeenCalled()
        expect(fetcher).not.toHaveBeenCalled()
        expect(captures).toEqual([])
        expect(seen).toEqual([])
      } finally {
        try {
          await ctx.fiber.dispose()
        } finally {
          await disposeProxy()
        }
      }
    },
  )
})
