import { once } from 'node:events'
import { Agent, createServer as createHttpServer, get, request } from 'node:http'
import { connect, createServer, Socket, type LookupFunction } from 'node:net'
import { connect as connectTls } from 'node:tls'
import { getGlobalDispatcher } from 'undici'
import { describe, expect, it, vi } from 'vitest'
import {
  installLocalOnlyGuard, isDestinationAllowed, isLocalPathAllowed, isLocalPathWithBaseAllowed,
  isLocalPipePath, isLoopbackAddress, isUrlDestinationAllowed, LocalOnlyEgressError,
  localOnlyHostResolverRules, localOnlyProxyBypassRules, parseAllowHostEntries, resolveLocalOnlyPolicy,
} from '../src/index.ts'

function policy(values: Record<string, string> = {}) {
  return resolveLocalOnlyPolicy({ get: key => values[key] === undefined ? undefined : { value: values[key] } })
}

describe('local-only destination matching', () => {
  it.each(['0', ' OFF ', 'FaLsE'])('opts out only with an explicit switch (%j)', (mode) => {
    expect(isDestinationAllowed('unlisted.invalid', 443, policy({ DSH_LOCAL_ONLY: mode }))).toBe(true)
  })

  it.each(['', 'no', 'undefined', '1', 'true', 'disabled'])('fails closed for %j', (mode) => {
    expect(isDestinationAllowed('unlisted.invalid', 443, policy({ DSH_LOCAL_ONLY: mode }))).toBe(false)
  })

  it.each(['localhost', 'Some.LocalHost.', '127.0.0.53', '[::1]', '::ffff:127.255.0.1', '0:0:0:0:0:ffff:7f00:1'])(
    'allows %s', (host) => { expect(isDestinationAllowed(host)).toBe(true) },
  )

  it.each(['0.0.0.0', '::', '::ffff:8.8.8.8', '[::ffff:808:808]', '127.999.0.1', '127.example', 'localhost.invalid'])(
    'does not treat %s as loopback', (host) => {
      expect(isLoopbackAddress(host)).toBe(false)
      expect(isDestinationAllowed(host)).toBe(false)
    },
  )

  it('matches exact hosts and wildcard labels with optional ports', () => {
    const rules = policy({ DSH_EGRESS_ALLOW_HOSTS: 'foo.EXAMPLE., *.remote.test:80 192.168.1.50:8080\n[2001:db8::3]:443' })
    expect(isDestinationAllowed('Foo.example.', 443, rules)).toBe(true)
    expect(isDestinationAllowed('sub.foo.example', 443, rules)).toBe(false)
    expect(isDestinationAllowed('a.b.remote.test', 80, rules)).toBe(true)
    expect(isDestinationAllowed('remote.test', 80, rules)).toBe(false)
    expect(isDestinationAllowed('badremote.test', 80, rules)).toBe(false)
    expect(isDestinationAllowed('origin.remote.test', 443, rules)).toBe(false)
    expect(isDestinationAllowed('192.168.1.50', 8080, rules)).toBe(true)
    expect(isDestinationAllowed('192.168.1.50', undefined, rules)).toBe(false)
    expect(isDestinationAllowed('2001:db8:0:0::3', 443, rules)).toBe(true)
  })
})

describe('profile socket hooks', () => {
  it('refuses TCP, TLS and HTTP before DNS, including positional and normalized arguments', async () => {
    const report = vi.fn()
    const release = installLocalOnlyGuard(policy(), report)
    const lookup = vi.fn<LookupFunction>()
    try {
      const host = 'blocked.invalid'
      for (const start of [
        () => new Socket().connect(443, host),
        () => connect({ port: 443, host, lookup }),
        () => connectTls({ port: 443, host, lookup }),
        () => get({ port: 80, host, lookup }),
      ]) {
        const request = start()
        await expect(once(request, 'error')).resolves.toMatchObject([{ code: 'LOCAL_ONLY_EGRESS_BLOCKED' }])
      }
      expect(lookup).not.toHaveBeenCalled()
      expect(report).toHaveBeenCalledWith(expect.stringMatching(/DSH_EGRESS_ALLOW_HOSTS=.*DSH_LOCAL_ONLY=0/))
    } finally {
      release()
    }
  })

  it('checks HTTP proxy targets and CONNECT before a loopback proxy receives them', async () => {
    const seen = vi.fn()
    const server = createHttpServer((_req, res) => { seen(); res.end() })
    server.on('connect', (_req, socket) => { seen(); socket.end() })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing proxy port')
    const { port } = address
    const options = { keepAlive: true, proxyEnv: { HTTP_PROXY: `http://127.0.0.1:${port}` } }
    const agent = new Agent(options)
    const release = installLocalOnlyGuard(policy())
    try {
      const forwarded = get('http://blocked.invalid/', { agent })
      await expect(once(forwarded, 'error')).resolves.toEqual([expect.any(LocalOnlyEgressError)])
      const tunnel = request({ host: '127.0.0.1', port, method: 'CONNECT', path: 'blocked.invalid:443' })
      tunnel.end()
      await expect(once(tunnel, 'error')).resolves.toEqual([expect.any(LocalOnlyEgressError)])
      expect(seen).not.toHaveBeenCalled()
    } finally {
      release()
      agent.destroy()
      server.close()
    }
  })

  it.each([true, false])('checks every localhost DNS result before dialling (all=%j)', async (all) => {
    const release = installLocalOnlyGuard(policy())
    const lookup: LookupFunction = (_name, options, done) => {
      expect(Boolean(options.all)).toBe(all)
      if (options.all) done(null, [{ address: '::1', family: 6 }, { address: '192.0.2.1', family: 4 }])
      else done(null, '::ffff:192.0.2.1', 6)
    }
    try {
      const socket = connect({ port: 8080, host: 'fixture.localhost', lookup, autoSelectFamily: all })
      const attempt = vi.fn()
      socket.on('connectionAttempt', attempt)
      await expect(once(socket, 'error')).resolves.toEqual([expect.any(LocalOnlyEgressError)])
      expect(attempt).not.toHaveBeenCalled()
    } finally {
      release()
    }
  })

  it('keeps localhost callbacks and the caller’s lookup function intact', async () => {
    const server = createServer((socket) => { socket.end() })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const release = installLocalOnlyGuard(policy())
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('missing test port')
      const lookup: LookupFunction = (_name, _options, done) => { done(null, '127.0.0.1', 4) }
      const options = Object.freeze({ host: 'test.localhost', port: address.port, lookup, family: 4 })
      const connected = vi.fn()
      const socket = connect(options, connected)
      await once(socket, 'close')
      expect(connected).toHaveBeenCalledOnce()
      expect(options.lookup).toBe(lookup)
    } finally {
      release()
      server.close()
    }
  })

  it('allows IPC and restores hooks even after nested and repeated disposal', async () => {
    const oldConnect = Object.getOwnPropertyDescriptor(Socket.prototype, 'connect')
    const oldDispatcher = getGlobalDispatcher()
    const oldHttp = Object.getOwnPropertyDescriptor(Agent.prototype, 'addRequest')
    const release = installLocalOnlyGuard(policy())
    const nested = installLocalOnlyGuard(policy({ DSH_EGRESS_ALLOW_HOSTS: 'allowed.invalid' }))
    try {
      expect(isDestinationAllowed('allowed.invalid')).toBe(true)
      release()
      release()
      expect(isDestinationAllowed('allowed.invalid')).toBe(true)
      const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\dsh-ipc-${process.pid}-missing` : `/tmp/dsh-ipc-${process.pid}-missing`
      await expect(once(connect(pipe), 'error')).resolves.toMatchObject([{ code: 'ENOENT' }])
    } finally {
      nested()
      nested()
      release()
    }
    expect(Object.getOwnPropertyDescriptor(Socket.prototype, 'connect')).toEqual(oldConnect)
    expect(getGlobalDispatcher()).toBe(oldDispatcher)
    expect(Object.getOwnPropertyDescriptor(Agent.prototype, 'addRequest')).toEqual(oldHttp)
    expect(isDestinationAllowed('allowed.invalid')).toBe(false)
  })

  it('blocks Windows remote UNC pipe paths on net.connect and http.request socketPath', async () => {
    expect(isLocalPipePath('\\\\.\\pipe\\dsh-ready', 'win32')).toBe(true)
    expect(isLocalPipePath('\\\\?\\pipe\\dsh-ready', 'win32')).toBe(true)
    expect(isLocalPipePath('\\\\127.0.0.1\\pipe\\dsh-ready', 'win32')).toBe(false)
    expect(isLocalPipePath('\\\\remote-host\\pipe\\dsh-ready', 'win32')).toBe(false)
    expect(isLocalPipePath('//remote-host/pipe/dsh-ready', 'win32')).toBe(false)
    expect(isLocalPipePath('\\\\.\\pipe\\..\\UNC\\remote-host\\pipe\\x', 'win32')).toBe(false)
    expect(isLocalPipePath('\\\\.\\pipe\\sub\\..\\..\\UNC\\remote-host\\pipe\\x', 'win32')).toBe(false)
    expect(isLocalPipePath('\\\\.\\pipe\\../UNC/remote-host/pipe/x', 'win32')).toBe(false)
    expect(isLocalPipePath('\\\\?\\pipe\\..\\UNC\\127.0.0.1\\pipe\\x', 'win32')).toBe(false)
    expect(isLocalPipePath('//remote-host/pipe/dsh-ready', 'linux')).toBe(false)
    expect(isLocalPipePath('/tmp/dsh-ready.sock', 'linux')).toBe(true)

    const release = installLocalOnlyGuard(policy())
    try {
      const blockedPipes = process.platform === 'win32'
        ? [
          '\\\\127.0.0.1\\pipe\\dsh-blocked-test',
          '\\\\.\\pipe\\..\\UNC\\remote-host\\pipe\\dsh-blocked-test',
          '\\\\.\\pipe\\..\\UNC\\127.0.0.1\\pipe\\dsh-blocked-test',
        ]
        : ['//remote-host/pipe/dsh-blocked-test']
      for (const remotePipe of blockedPipes) {
        const socket = connect(remotePipe)
        await expect(once(socket, 'error')).resolves.toEqual([expect.any(LocalOnlyEgressError)])
        const objSocket = connect({ path: remotePipe })
        await expect(once(objSocket, 'error')).resolves.toEqual([expect.any(LocalOnlyEgressError)])
        const req = request({ socketPath: remotePipe, path: '/' })
        await expect(once(req, 'error')).resolves.toEqual([expect.any(LocalOnlyEgressError)])
      }
    } finally {
      release()
    }
  })

  it('rejects NT device-path SMB aliases, traversal, and non-IPv6 percent-suffix spoofing', () => {
    const env = { DSH_EGRESS_ALLOW_HOSTS: 'api.example.com' }
    // Non-IPv6 % suffix and invalid/dotted IPv6 zone-IDs must NEVER be stripped into a permitted host.
    expect(isDestinationAllowed('localhost%.attacker.test', 80, policy(env))).toBe(false)
    expect(isDestinationAllowed('api.example.com%.attacker.test', 443, policy(env))).toBe(false)
    expect(isDestinationAllowed('::1%_secret.attacker.test', 80, policy(env))).toBe(false)
    expect(isDestinationAllowed('::1%secret.attacker.test', 80, policy(env))).toBe(false)
    expect(isLoopbackAddress('::1%_secret.attacker.test')).toBe(false)
    expect(isLoopbackAddress('::1%secret.attacker.test')).toBe(false)
    expect(isLoopbackAddress('::1%lo')).toBe(true)
    expect(isUrlDestinationAllowed('https://api.example.com%.attacker.test/v1', env)).toBe(false)
    expect(isLocalPathAllowed('\\\\localhost%.attacker.test\\share\\file', env, 'win32')).toBe(false)

    // Strict Windows device-path allowlist blocks NT namespace SMB aliases, \??\, *.localhost shares, Unicode wſl$, and `/` tricks.
    for (const blocked of [
      '\\??\\UNC\\remote-host\\C$\\Windows\\win.ini',
      '/??/UNC/remote-host/C$/Windows/win.ini',
      '\\??\\GLOBALROOT\\Device\\Mup\\remote-host\\C$\\Windows\\win.ini',
      '\\\\.\\UNC\\remote-host\\C$\\Windows\\win.ini',
      '\\\\?\\GLOBALROOT\\Device\\Mup\\remote-host\\C$\\Windows\\win.ini',
      '\\\\?\\Global\\UNC\\remote-host\\C$\\Windows\\win.ini',
      '\\\\.\\C:\\..\\UNC\\remote-host\\C$\\Windows\\win.ini',
      '\\\\?\\C:\\..\\UNC\\remote-host\\C$\\Windows\\win.ini',
      '\\\\.\\Device\\LanmanRedirector\\remote-host\\share',
      '\\\\evil.localhost\\share\\file',
      '\\\\w\u017fl$\\Ubuntu\\home\\file',
      '\\\\w\u017fl.localhost\\Ubuntu\\home\\file',
      '\\\\?\\UNC\\localhost/.attacker.invalid\\share\\file',
      '//?/UNC/localhost/share/file',
      '\\\\\\remote-host\\share',
    ]) {
      expect(isLocalPathAllowed(blocked, env, 'win32')).toBe(false)
      expect(isLocalPathWithBaseAllowed(blocked, 'C:\\workspace', env, 'win32')).toBe(false)
    }

    // Legitimate local Windows paths, WSL namespaces, and allowlisted UNC hosts remain permitted.
    for (const allowed of [
      'C:\\workspace\\file.ts',
      '\\\\?\\C:\\workspace\\file.ts',
      '\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\workspace\\file.ts',
      '\\\\.\\nul',
      '\\\\.\\pipe\\dsh-ready',
      '\\\\wsl.localhost\\Ubuntu\\home\\user\\file.ts',
      '\\\\wsl$\\Ubuntu\\home\\user\\file.ts',
      '\\\\?\\UNC\\localhost\\share\\file.ts',
      '\\\\?\\UNC\\api.example.com\\share\\file.ts',
      '\\\\.\\UNC\\127.0.0.1\\share\\file.ts',
    ]) {
      expect(isLocalPathAllowed(allowed, env, 'win32')).toBe(true)
    }
  })

  it('enforces canonical wildcard and port matching in isUrlDestinationAllowed and handles IPv6 zones cleanly', async () => {
    const env = { DSH_EGRESS_ALLOW_HOSTS: '*.example.com, api.pinned.invalid:8443, api.std.invalid:443' }
    expect(isUrlDestinationAllowed('https://sub.example.com/v1', env)).toBe(true)
    expect(isUrlDestinationAllowed('https://example.com/v1', env)).toBe(false)
    expect(isUrlDestinationAllowed('https://api.std.invalid/v1', env)).toBe(true)
    expect(isUrlDestinationAllowed('https://api.pinned.invalid:8443/v1', env)).toBe(true)
    expect(isUrlDestinationAllowed('https://api.pinned.invalid/v1', env)).toBe(false)
    expect(isUrlDestinationAllowed('http://127.0.0.2:8084/v1', env)).toBe(true)
    expect(isUrlDestinationAllowed('https://localhost:3080', env)).toBe(true)
    expect(parseAllowHostEntries(env)).toEqual([
      { host: '*.example.com' },
      { host: 'api.pinned.invalid', port: '8443' },
      { host: 'api.std.invalid', port: '443' },
    ])
    expect(localOnlyHostResolverRules(policy(env))).toBe(
      'MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1, EXCLUDE ::1, EXCLUDE *.example.com, EXCLUDE api.pinned.invalid, EXCLUDE api.std.invalid',
    )
    expect(localOnlyHostResolverRules(policy())).not.toContain('127.*')
    expect(localOnlyProxyBypassRules(policy(env))).toBe(
      '<-loopback>;127.0.0.0/8;localhost;*.localhost;[::1];*.example.com;api.pinned.invalid:8443;api.std.invalid:443',
    )

    // When local-only is disabled, IPv6 zone-IDs must not fail with TypeError: Invalid URL in guardHttp.
    const releaseOff = installLocalOnlyGuard(policy({ DSH_LOCAL_ONLY: '0' }))
    try {
      const reqOff = request({ host: 'fe80::1%1', port: 80, timeout: 50 })
      const [errOff] = await once(reqOff, 'error') as [Error]
      expect(errOff).not.toBeInstanceOf(TypeError)
      expect(errOff).not.toBeInstanceOf(LocalOnlyEgressError)
    } finally {
      releaseOff()
    }

    // When local-only is enabled, IPv6 zone-IDs are denied cleanly as LocalOnlyEgressError.
    const releaseOn = installLocalOnlyGuard(policy())
    try {
      const reqOn = request({ host: 'fe80::1%1', port: 80 })
      await expect(once(reqOn, 'error')).resolves.toEqual([expect.any(LocalOnlyEgressError)])
    } finally {
      releaseOn()
    }
  })
})
