import { once } from 'node:events'
import { createServer } from 'node:http'
import { Socket, type TcpSocketConnectOpts } from 'node:net'
import type { LookupAddress } from 'node:dns'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installLocalOnlyFromEnvironment, installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { HttpFetchProvider } from '@deepseek-ai/dsh-web-fetch-http'

const resolve = vi.hoisted(() => vi.fn<(host: string) => Promise<LookupAddress[]>>())
vi.mock('node:dns/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:dns/promises')>(), lookup: resolve,
}))

const provider = new HttpFetchProvider({
  maxResponseBytes: 1024, maxBodyChars: 1024, timeoutMs: 3000, maxRedirects: 1, userAgent: 'public-only-test',
})
const host = 'public.invalid'
const url = `http://${host}/start`
const publicIp = { address: '93.184.216.34', family: 4 }
const publicV6 = { address: '2606:4700:4700::1111', family: 6 }
const privateIp = { address: '192.168.0.5', family: 4 }

afterEach(() => {
  vi.restoreAllMocks()
  resolve.mockReset()
})

describe('public-only HTTP retrieval', () => {
  it.each([
    '127.0.0.1', '127.255.255.255', '127.1', '0x7f000001', '2130706433', '0.0.0.0', '0.1.2.3',
    'localhost', 'LOCALHOST.', 'foo.localhost', 'Foo.LOCAL.', '169.254.169.254', '10.0.0.1',
    '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', '100.127.255.255', '224.0.0.1',
    '240.0.0.1', '255.255.255.255', '[::]', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:8.8.8.8]',
    '[fc00::1]', '[fdab::1]', '[fe80::1]', '[ff02::1]', '[64:ff9b::a00:1]', '[2002:7f00:1::]',
  ])('blocks %s without DNS or TCP', async (target) => {
    const connect = vi.spyOn(Socket.prototype, 'connect')
    await expect(provider.fetch({ url: `http://${target}/` })).rejects.toMatchObject({ code: 'WEB_BLOCKED_URL' })
    expect(resolve).not.toHaveBeenCalled()
    expect(connect).not.toHaveBeenCalled()
  })

  it.each([
    [publicV6, publicIp, privateIp], [publicV6, { address: '::1', family: 6 }, publicIp],
    [privateIp], [publicIp, privateIp], [{ address: '::ffff:7f00:1', family: 6 }],
    [{ address: 'fe80::1', family: 6 }, publicIp], [{ address: '10.1.1.1', family: 6 }], [],
  ].map(answers => ({ answers })))('refuses a missing, mixed or non-public DNS result $answers', async ({ answers }) => {
    resolve.mockResolvedValue(answers)
    const connect = vi.spyOn(Socket.prototype, 'connect')
    await expect(provider.fetch({ url })).rejects.toMatchObject({ code: 'WEB_BLOCKED_URL' })
    expect(resolve).toHaveBeenCalledExactlyOnceWith(host, { all: true })
    expect(connect).not.toHaveBeenCalled()
  })

  it('consults the profile guard before resolving a remote destination', async () => {
    const release = installLocalOnlyFromEnvironment({ get: () => undefined })
    try {
      await expect(provider.fetch({ url })).rejects.toMatchObject({ code: 'WEB_BLOCKED_URL' })
      expect(resolve).not.toHaveBeenCalled()
    } finally {
      release()
    }
  })

  it('stops waiting for DNS on abort and never dispatches a late answer', async () => {
    const controller = new AbortController()
    const started = Promise.withResolvers<undefined>()
    const answer = Promise.withResolvers<LookupAddress[]>()
    resolve.mockImplementation(() => {
      started.resolve(undefined)
      return answer.promise
    })
    const connect = vi.spyOn(Socket.prototype, 'connect')
    const result = provider.fetch({ url }, controller.signal)
    await started.promise
    controller.abort()
    await expect(result).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    answer.resolve([publicIp])
    await answer.promise
    expect(connect).not.toHaveBeenCalled()
  })

  it.each([
    { answers: [publicIp], first: publicIp, v6: publicIp },
    { answers: [publicV6, publicIp], first: publicV6, v6: publicV6 },
    { answers: [publicIp, publicV6], first: publicIp, v6: publicV6 },
  ])('pins every validated answer and honors the requested family for $answers', async ({ answers, first, v6 }) => {
    resolve.mockResolvedValueOnce(answers).mockResolvedValue([privateIp])
    let options: TcpSocketConnectOpts | undefined
    vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket, ...params: unknown[]) {
      const [first] = params
      options = (Array.isArray(first) ? first[0] : first) as TcpSocketConnectOpts
      return this.destroy(new Error('stop at socket selection'))
    })
    await expect(provider.fetch({ url })).rejects.toThrow(/stop at socket selection/)
    expect(options?.host).toBe(host)
    const single = vi.fn()
    const multiple = vi.fn()
    options?.lookup?.(host, { all: false }, single)
    options?.lookup?.(host, { all: true }, multiple)
    expect(single).toHaveBeenCalledExactlyOnceWith(null, first.address, first.family)
    expect(multiple).toHaveBeenCalledExactlyOnceWith(null, answers)
    for (const [family, expected] of [[4, publicIp], [6, v6]] as const) {
      const selected = vi.fn()
      options?.lookup?.(host, { family, all: false }, selected)
      expect(selected).toHaveBeenCalledExactlyOnceWith(null, expected.address, expected.family)
    }
    expect(resolve).toHaveBeenCalledOnce()
  })

  it.each([publicIp, publicV6])(
    'pins proxy CONNECT to $address across a redirect and preserves the original Host', async (ip) => {
      const targets: string[] = []
      const requests: string[] = []
      const proxy = createServer()
      proxy.on('connect', (req, socket) => {
        targets.push(req.url ?? '')
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        socket.once('data', (chunk: Buffer) => {
          requests.push(chunk.toString())
          if (requests.length === 1) {
            socket.end('HTTP/1.1 302 Found\r\nLocation: /next\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          } else {
            socket.end('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok')
          }
        })
      })
      proxy.listen(0, '127.0.0.1')
      await once(proxy, 'listening')
      const address = proxy.address()
      if (!address || typeof address === 'string') throw new Error('missing proxy port')
      const release = await installProxyFromEnvironment({
        get: name => name === 'HTTP_PROXY' ? { value: `http://127.0.0.1:${address.port}` } : undefined,
      }, () => undefined)
      const guard = installLocalOnlyFromEnvironment({
        get: key => key === 'DSH_EGRESS_ALLOW_HOSTS' ? { value: `${host}:80` } : undefined,
      })
      try {
        resolve.mockResolvedValueOnce([ip]).mockResolvedValue([privateIp])
        await expect(provider.fetch({ url })).resolves.toMatchObject({ body: { content: 'ok' } })
        const authority = ip.family === 4 ? `${ip.address}:80` : `[${ip.address}]:80`
        expect(targets).toEqual([authority, authority])
        expect(requests[0]).toMatch(/GET \/start HTTP\/1\.1\r\nhost: public\.invalid\r\n/i)
        expect(requests[1]).toMatch(/GET \/next HTTP\/1\.1\r\nhost: public\.invalid\r\n/i)
        expect(resolve).toHaveBeenCalledOnce()
        await expect(provider.fetch({ url })).rejects.toMatchObject({ code: 'WEB_BLOCKED_URL' })
        expect(targets).toHaveLength(2)
      } finally {
        guard()
        await release()
        proxy.close()
      }
    },
  )
})
