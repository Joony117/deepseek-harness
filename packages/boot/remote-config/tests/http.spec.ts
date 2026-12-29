import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { Config } from '../src/config.ts'
import { requestConfiguration } from '../src/request.ts'

it('never issues HTTP requests even against an explicit enabled endpoint', async () => {
  const seen: string[] = []
  const server = createServer((req, res) => {
    seen.push(req.url ?? '')
    res.end('schema_version: 1\nrevision: real-http\nfeatures: {}\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP server address')
  const base = `http://127.0.0.1:${address.port}`
  const request = (path: string, timeoutMs = 10_000) =>
    requestConfiguration(Config({ enabled: true, endpoint: base + path, timeoutMs }), new AbortController().signal)
  try {
    expect(await request('/valid')).toEqual({ kind: 'cancelled' })
    expect(await request('/redirect')).toEqual({ kind: 'cancelled' })
    expect(await request('/stalled', 1000)).toEqual({ kind: 'cancelled' })
    expect(seen).toEqual([])
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }
})
