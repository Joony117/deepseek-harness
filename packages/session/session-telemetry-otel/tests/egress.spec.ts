import OTel from '@deepseek-ai/dsh-otel'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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
const proxied: string[] = []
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

function capture(request: IncomingMessage, response: ServerResponse, destination: string[], status: number): void {
  const chunks: Buffer[] = []
  request.on('data', chunk => chunks.push(chunk as Buffer))
  request.on('end', () => {
    destination.push(Buffer.concat(chunks).toString())
    response.writeHead(status, { 'content-type': 'application/json' }).end('{}')
  })
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'dsh-otel-egress-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const proxy = createServer((request, response) => {
    seen.push(request.url ?? '')
    if (request.method === 'POST') capture(request, response, proxied, 403)
    else response.writeHead(502).end('fake-proxy')
  })
  proxy.on('connect', (request, socket) => {
    seen.push(request.url ?? '')
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
  })
  proxyUrl = await listen(proxy)
  const loopbackUrl = await listen(createServer((request, response) => {
    capture(request, response, captures, 200)
  }))
  collectorUrl = loopbackUrl.replace('127.0.0.1', 'otel-direct.invalid')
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
    if (bypass && name === 'NO_PROXY') return { value: new URL(collectorUrl).hostname }
    if (name === 'HTTP_PROXY' || name === 'HTTPS_PROXY') return { value: proxyUrl }
    return undefined
  } }
}

describe.each([true, false])('session-telemetry-otel egress with collector bypass=%s', (bypass) => {
  it.each(['mock', 'deepseek-official', 'unknown-provider', undefined])(
    'routes only feedback-authorized history for provider %s without direct fallback after proxy rejection',
    async (provider) => {
      seen.length = 0
      captures.length = 0
      proxied.length = 0
      const disposeProxy = await installProxyFromEnvironment(proxyEnv(bypass), () => undefined)
      const ctx = new Context()
      ctx.plugin(OTel)
      try {
        // An unrelated destination still reaches the proxy when the collector is exempt.
        const response = await fetch('http://proxy-probe.invalid/')
        await response.text()
        expect(response.status).toBe(502)
        expect(seen.length).toBeGreaterThan(0)
        seen.length = 0

        await ctx.plugin(SessionStore)
        await ctx.plugin(MemorySessionDataService)
        const fiber = await ctx.plugin(OpenTelemetrySessionBackend, {
          mode: SessionTelemetryMode.FEEDBACK_ONLY,
          exporter: {
            url: `${collectorUrl}/v1/logs`,
            timeoutMillis: 1_000,
            // Resolve only the SDK's collector connection, not the global fetch dispatcher.
            httpAgentOptions: {
              lookup: (_host, options, callback) => {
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
        await fiber.dispose()

        expect(captures).toHaveLength(bypass ? 1 : 0)
        expect(proxied).toHaveLength(bypass ? 0 : 1)
        const wire = [...captures, ...proxied].join('')
        expect(wire).toContain('explicit egress feedback')
        expect(wire).toContain('turn/start')
        expect(wire).not.toContain('turn/end')
        expect(wire).not.toContain('telemetry.op')
        expect(seen).toEqual(bypass ? [] : [`${collectorUrl}/v1/logs`])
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
