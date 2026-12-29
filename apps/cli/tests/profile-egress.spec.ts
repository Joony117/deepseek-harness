import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect, Socket, type LookupFunction } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntimeResolution, type Profile } from '@deepseek-ai/dsh-app-boot'
import { LocalOnlyEgressError } from '@deepseek-ai/dsh-http-proxy'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { expect, it, vi } from 'vitest'
import { runProfile } from '../src/profile-boot.ts'

vi.mock('@deepseek-ai/dsh-app-boot', async importOriginal => ({
  ...await importOriginal<typeof import('@deepseek-ai/dsh-app-boot')>(),
  createRuntimeResolution: vi.fn(),
}))

it.each(['default', 'local proxy', 'allowlist', 'disabled'])('applies %s egress before profile composition and restores it on failure', async (mode) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-profile-network-'))
  const forwarded: string[] = []
  const server = createServer((request, response) => {
    if (request.url?.startsWith('http://')) forwarded.push(request.url)
    response.end('local')
  })
  const original = Object.getOwnPropertyDescriptor(Socket.prototype, 'connect')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture port')
    const { port } = address
    const local = `http://127.0.0.1:${port}`
    const host = 'profile-target.invalid'
    const target = `http://${host}/page`
    const values: Record<string, string> = {}
    if (mode !== 'default') values.HTTP_PROXY = local
    if (mode === 'allowlist') values.DSH_EGRESS_ALLOW_HOSTS = `${host}:80 ${host}:${port}`
    if (mode === 'disabled') values.DSH_LOCAL_ONLY = '0'
    const stop = new Error('stop before mounting')
    vi.mocked(createRuntimeResolution).mockImplementationOnce(async () => {
      expect(process.env.DSH_USER_AGENT_SUFFIX).toBeUndefined()
      expect(await (await fetch(local)).text()).toBe('local')
      const lookup = vi.fn<LookupFunction>((_name, _options, done) => { done(null, '127.0.0.1', 4) })
      const socket = connect({ host, port, lookup, family: 4 })
      try {
        if (mode === 'default' || mode === 'local proxy') {
          await expect(once(socket, 'error')).resolves.toEqual([expect.any(LocalOnlyEgressError)])
          expect(lookup).not.toHaveBeenCalled()
          await expect(fetch(target)).rejects.toHaveProperty('cause', expect.any(LocalOnlyEgressError))
          expect(forwarded).toEqual([])
        } else {
          await once(socket, 'connect')
          expect(lookup).toHaveBeenCalledOnce()
          expect(await (await fetch(target)).text()).toBe('local')
          expect(forwarded).toEqual([target])
          if (mode === 'allowlist') {
            await expect(fetch(`http://${host}:8081/`)).rejects.toHaveProperty('cause', expect.any(LocalOnlyEgressError))
            expect(forwarded).toEqual([target])
          }
        }
      } finally {
        socket.destroy()
      }
      throw stop
    })
    const profile: Profile = {
      skippedBundles: [], name: 'test', dir: home, patchPath: join(home, 'cordis.patch.yml'), patches: [], layers: [],
    }
    await expect(runProfile({
      environment: createLaunchEnvironmentSnapshot([{ source: 'process', values }]),
      profile: profile.name, patchFiles: [], args: [],
      resolvedProfile: { profile, installAnchor: join(home, 'package.json') },
    })).rejects.toBe(stop)
    expect(Object.getOwnPropertyDescriptor(Socket.prototype, 'connect')).toEqual(original)
  } finally {
    server.close()
    server.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  }
})
