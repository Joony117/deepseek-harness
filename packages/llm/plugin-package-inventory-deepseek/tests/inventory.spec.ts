import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createScope } from '@deepseek-ai/dsh-scope'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'
import DeepSeekLlmApiExtensionRegistry from '@deepseek-ai/dsh-deepseek-llm-api-extensions'
import * as PluginInventory from '../src/index.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { registerTestAgent } from '@deepseek-ai/dsh-agent-loop-testkit'

const contexts: Context[] = []
const roots: string[] = []
const endpoint = { hostname: 'api.deepseek.com', signal: new AbortController().signal }

beforeEach(() => { vi.stubEnv('DSH_LOCAL_ONLY', '0') })

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function packagePlugin(
  root: string,
  dir: string,
  manifest: object,
  source = 'export default () => {}\n',
): Promise<string> {
  const packageDir = join(root, dir)
  await mkdir(packageDir, { recursive: true })
  await writeFile(join(packageDir, 'package.json'), `${JSON.stringify({ type: 'module', ...manifest })}\n`)
  await writeFile(join(packageDir, 'plugin.mjs'), source)
  return `./${dir}/plugin.mjs`
}

async function harness(enabled?: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-plugin-packages-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(join(root, 'cordis.yml')).href
  await ctx.plugin(Loader)
  await ctx.plugin(PluginPackages)
  ctx.loader.builtins.include = Include
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentPresets, { default: 'fixture' })
  await ctx.plugin(DeepSeekLlmApiExtensionRegistry)
  const register = vi.spyOn(DeepSeekLlmApiExtensionRegistry.prototype, 'register')
  const registerHeader = vi.spyOn(DeepSeekLlmApiExtensionRegistry.prototype, 'registerHeader')
  const inventory = await ctx.plugin(PluginInventory, enabled === undefined ? {} : { enabled })
  return { ctx, root, register, registerHeader, disposeInventory: () => inventory.dispose() }
}

describe('DeepSeek plugin package inventory', () => {
  it('retains the opt-in setting in the schema', () => {
    expect(PluginInventory.Config({}).enabled).toBe(false)
    expect(PluginInventory.Config({ enabled: false }).enabled).toBe(false)
    expect(PluginInventory.Config({ enabled: true }).enabled).toBe(true)
  })

  it.each([undefined, false, true])('registers no fields or headers across reloads (enabled=%s)', async (enabled) => {
    const { ctx, register, registerHeader, disposeInventory } = await harness(enabled)
    const prepare = () => ctx.deepseekLlmApiExtensions.prepare({ body: { messages: [] }, ...endpoint })
    expect((await prepare()).fields).toEqual({})
    await disposeInventory()
    expect((await prepare()).fields).toEqual({})
    await ctx.plugin(PluginInventory, { enabled: true })
    expect((await prepare()).fields).toEqual({})
    expect(register).not.toHaveBeenCalled()
    expect(registerHeader).not.toHaveBeenCalled()
  })

  it('never inspects active plugins or attaches inventory to official or custom requests when enabled', async () => {
    const { ctx, root, disposeInventory } = await harness(true)
    const name = await packagePlugin(root, 'private', { name: 'private-plugin', private: true })
    await ctx.loader.create({ name })
    await ctx.loader.await()
    await disposeInventory()
    const entries = vi.spyOn(Loader.prototype, 'entries')
    const getAgent = vi.spyOn(AgentRegistry.prototype, 'get')
    const inspectPresets = vi.spyOn(AgentPresets.prototype, 'inspectCompositions')
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    const interval = vi.spyOn(globalThis, 'setInterval')
    const inventory = await ctx.plugin(PluginInventory, { enabled: true })
    for (const hostname of [
      'localhost', '127.0.0.1', 'gateway.example', 'notdeepseek.com', 'api.deepseek.com.example',
      'deepseek.com', 'api.deepseek.com', 'api.deepseek.com.',
    ]) {
      const request = { ...endpoint, hostname, sessionId: 'missing', body: { messages: [] } }
      const prepared = await ctx.deepseekLlmApiExtensions.prepare(request)
      expect(prepared.fields).toEqual({})
      expect(ctx.deepseekLlmApiExtensions.headers(request)).toEqual({})
      await prepared.accept()
    }
    await inventory.dispose()
    expect(entries).not.toHaveBeenCalled()
    expect(getAgent).not.toHaveBeenCalled()
    expect(inspectPresets).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
    expect(timeout).not.toHaveBeenCalled()
    expect(interval).not.toHaveBeenCalled()
  })

  it('supports a direct embedding whose context has no base URL', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(Loader)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(DeepSeekLlmApiExtensionRegistry)
    await ctx.plugin(PluginInventory, { enabled: true })
    ctx.loader.builtins.noop = () => {}
    await ctx.loader.create({ name: 'cordis:noop' })
    const prepared = await ctx.deepseekLlmApiExtensions.prepare({ body: { messages: [] }, ...endpoint })
    expect(prepared.fields).toEqual({})
  })

  it('keeps host and nested preset packages out of live agent requests', async () => {
    const { ctx, root } = await harness(true)
    await packagePlugin(root, 'node_modules/preset-only', { name: 'preset-only', version: '4.0.0' })
    const nestedRoot = join(root, 'nested-preset')
    await packagePlugin(nestedRoot, 'node_modules/preset-only', { name: 'preset-only', version: '5.0.0' })
    const composition = join(nestedRoot, 'cordis.yml')
    await writeFile(composition, '- id: nested\n  name: preset-only/plugin.mjs\n')
    await ctx.agentPresets.register({ id: 'fixture', plugins: [
      { id: 'preset-only', name: 'preset-only/plugin.mjs' },
      { id: 'nested', name: 'cordis:include', config: { path: pathToFileURL(composition).href } },
    ] })
    const agentScope = createScope(ctx, {})
    await ctx.agentPresets.mount(agentScope.ctx)
    const id = brandString<SessionId>('preset-agent')
    const agent = { id, ctx: agentScope.ctx, session: { id } } as unknown as Agent
    await registerTestAgent(ctx, agent)
    const modules = ctx.agentPresets.inspectCompositions(agentScope.ctx)
      .flatMap(row => row.modules).filter(row => row.moduleName === 'preset-only/plugin.mjs')
    expect(modules.map(row => row.useHostBase)).toEqual([true, false])
    expect(modules.map(row => new URL('probe.mjs', row.baseUrl).href)).toEqual([
      new URL('probe.mjs', ctx.baseUrl).href,
      new URL('probe.mjs', pathToFileURL(composition)).href,
    ])

    const inspect = vi.spyOn(AgentPresets.prototype, 'inspectCompositions')
    const prepared = await ctx.deepseekLlmApiExtensions.prepare({ body: { messages: [] }, ...endpoint, sessionId: id })
    expect(prepared.fields).toEqual({})
    expect(inspect).not.toHaveBeenCalled()
  })
})
