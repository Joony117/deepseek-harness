import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import * as identity from '@deepseek-ai/dsh-anonymous-user-id'
import { DomainCache } from '../src/cache.ts'
import { CONFIG_ENDPOINT } from '../src/config.ts'
import RemoteConfig from '../src/index.ts'
import { load } from 'js-yaml'

vi.mock('node:timers/promises', { spy: true })

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function boot(root: string, enabled: boolean | undefined, endpoint = 'https://example.test/config', withAccount = false) {
  const ctx = new Context()
  contexts.push(ctx)
  const changed = vi.fn<(change: StorageDomain.DomainChanged) => void>()
  ctx.on('domain/changed', changed)
  ctx.baseUrl = pathToFileURL(root).href + '/'
  const getDeviceIdentity = vi.fn(async () => ({ userId: 'abc' }))
  if (withAccount) ctx.provide('deepseekAccount', { getDeviceIdentity })
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, { include: Include, storage: Storage, json: StorageJson, domain: StorageDomain, config: RemoteConfig })
  const shipped = load(await readFile(new URL('../../../../apps/desktop-host/cordis.patch.yml', import.meta.url), 'utf8')) as {
    insert: { id: string; disabled: boolean; config: { enabled: boolean } }[]
  }[]
  const row = shipped.flatMap(patch => patch.insert).find(entry => entry.id === 'remote-config')
  if (!row) throw new Error('Missing Desktop remote-config row')
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    '- name: cordis:storage', '- name: cordis:json', '  config:', `    root: ${JSON.stringify(join(root, 'storages'))}`,
    '- name: cordis:domain', '  config:', '    backend: json', '- name: cordis:config', `  disabled: ${row.disabled}`,
    '  config:', `    enabled: ${enabled ?? row.config.enabled}`, `    endpoint: ${endpoint}`, '',
  ].join('\n'))
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  return { ctx, changed, getDeviceIdentity }
}

it('keeps the shipped Desktop service readable without requesting settings or touching the home identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-remote-config-'))
  roots.push(root)
  vi.stubEnv('DSH_HOME', root)
  const readId = vi.spyOn(identity, 'getOrCreateAnonymousUserId')
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  const { ctx } = await boot(root, undefined, CONFIG_ENDPOINT, true)
  const observed = vi.fn()
  const unsubscribe = ctx.remoteConfig.subscribe(observed)
  expect(ctx.remoteConfig.get().source).toBe('default')
  expect(observed).toHaveBeenCalledExactlyOnceWith(ctx.remoteConfig.get())
  unsubscribe()
  await ctx.fiber.dispose()
  expect(fetcher).not.toHaveBeenCalled()
  expect(readId).not.toHaveBeenCalled()
  expect(await readdir(root)).not.toContain('.anonymous-user-id')
})

it.each([
  [CONFIG_ENDPOINT, true],
  [CONFIG_ENDPOINT, false],
  ['https://example.test/config', true],
] as const)('serves one immutable default snapshot with polling enabled at %s (account=%s)', async (endpoint, withAccount) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-remote-config-'))
  roots.push(root)
  vi.stubEnv('DSH_HOME', root)
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  const readId = vi.spyOn(identity, 'getOrCreateAnonymousUserId')
  const fetcher = vi.fn(async () => new Response('schema_version: 1\nrevision: ignored\nfeatures: {}'))
  vi.stubGlobal('fetch', fetcher)
  const timeout = vi.spyOn(globalThis, 'setTimeout')
  const interval = vi.spyOn(globalThis, 'setInterval')
  vi.mocked(delay).mockClear()
  const loadCache = vi.spyOn(DomainCache.prototype, 'load')
  const { ctx, changed, getDeviceIdentity } = await boot(root, true, endpoint, withAccount)
  const snapshot = ctx.remoteConfig.get()
  expect(snapshot).toStrictEqual({
    source: 'default', configuration: undefined, features: { auto_enable_experimental_plugins: false }, lastSuccessAt: undefined,
  })
  expect(Object.isFrozen(snapshot)).toBe(true)
  expect(Object.isFrozen(snapshot.features)).toBe(true)
  const observed = vi.fn()
  const unsubscribe = ctx.remoteConfig.subscribe(observed)
  const syncDispose = ctx.remoteConfig.subscribe(() => { throw new Error('sync subscriber boom') })
  const asyncDispose = ctx.remoteConfig.subscribe(async () => { throw new Error('async subscriber boom') })
  expect(observed).toHaveBeenCalledExactlyOnceWith(snapshot)
  expect(observed.mock.calls[0]![0]).toBe(snapshot)
  expect(ctx.remoteConfig.get()).toBe(snapshot)
  syncDispose()
  asyncDispose()
  unsubscribe()
  unsubscribe()
  await ctx.fiber.dispose()
  expect(observed).toHaveBeenCalledOnce()
  expect(fetcher).not.toHaveBeenCalled()
  expect(readId).not.toHaveBeenCalled()
  expect(getDeviceIdentity).not.toHaveBeenCalled()
  expect(timeout).not.toHaveBeenCalled()
  expect(interval).not.toHaveBeenCalled()
  expect(delay).not.toHaveBeenCalled()
  expect(loadCache).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
  expect(await readdir(root)).not.toContain('.anonymous-user-id')
})

it.each([
  ['cached configuration', JSON.stringify({ version: 1, record: {
    endpoint: CONFIG_ENDPOINT, fetchedAt: 123,
    configuration: { schema_version: 1, revision: 'saved', features: { auto_enable_experimental_plugins: true } },
  } })],
  ['truncated JSON', '{'],
  ['unsupported version', '{"version":99,"record":{}}'],
  ['invalid configuration', '{"version":1,"record":{}}'],
])('leaves %s untouched when enabled through YAML', async (_case, saved) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-remote-config-'))
  roots.push(root)
  vi.stubEnv('DSH_HOME', root)
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  const directory = join(root, 'storages/remote_config/snapshots')
  const file = join(directory, 'current.json')
  await mkdir(directory, { recursive: true })
  await writeFile(file, saved)
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  const { ctx, changed } = await boot(root, true, CONFIG_ENDPOINT)
  expect(ctx.remoteConfig.get().source).toBe('default')
  expect(ctx.remoteConfig.get().features.auto_enable_experimental_plugins).toBe(false)
  await ctx.fiber.dispose()
  expect(changed).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
  expect(await readdir(directory)).toEqual(['current.json'])
  expect(await readFile(file, 'utf8')).toBe(saved)
})
