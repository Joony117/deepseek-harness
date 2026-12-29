/** Default model references remain live without a settings service. */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { LlmAdapter, type ReasoningEffortId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { isAllowedEgressUrl, isLocalOnlyMode } from '../src/egress.ts'
import DefaultModel from '../src/index.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'

it('reads complete selections from volatile config and clears omitted reasoning effort', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const live = await liveConfig(ctx, DefaultModel, { provider: 'p', model: 'm' })
  const consumer = ctx.agentDefaultModel
  await live.update({ provider: 'q', model: 'n', reasoningEffort: 'high' })
  expect(consumer.currentSelection()).toEqual({ provider: 'q', model: 'n', reasoningEffort: 'high' })
  await live.replace({ provider: 'p', model: 'm' })
  expect(consumer.currentSelection()).toEqual({ provider: 'p', model: 'm' })
  await consumer.saveSelection({ provider: 'unsaved', model: 'unsaved' })
  expect(consumer.currentSelection()).toEqual({ provider: 'p', model: 'm' })
})

it('persists complete selections through its owning profile entry', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx } = await configurationFixture({ hmr: false })
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'next', reasoningEffort: brandString<ReasoningEffortId>('high') })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'next', reasoningEffort: 'high' })
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'final' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'final' })
  const standalone = new Context()
  onTestFinished(() => standalone.fiber.dispose())
  await standalone.plugin(DefaultModel, { provider: 'test', model: 'original' })
  await standalone.agentDefaultModel.saveSelection({ provider: 'test', model: 'ignored' })
  expect(standalone.agentDefaultModel.currentSelection().model).toBe('original')
})

it('serializes overlapping saves and continues after a rejected write', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx } = await configurationFixture({ hmr: false })
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const editor = ctx.configEditor
  const edit = editor.edit.bind(editor)
  const calls: string[] = []
  const intercepted = vi.spyOn(editor, 'edit').mockImplementationOnce(async () => {
    calls.push('rejected')
    entered.resolve(undefined)
    await release.promise
    throw new Error('read-only document')
  }).mockImplementation(async (entry, change) => {
    calls.push('saved')
    await edit(entry, change)
  })
  const first = ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'rejected' })
  const failed = expect(first).rejects.toThrow('read-only document')
  const lastSelection = { provider: 'test', model: 'final' }
  const last = ctx.agentDefaultModel.saveSelection(lastSelection)
  onTestFinished(async () => {
    release.resolve(undefined)
    await Promise.allSettled([failed, last])
    intercepted.mockRestore()
  })
  lastSelection.model = 'mutated'
  await entered.promise
  expect(calls).toEqual(['rejected'])
  release.resolve(undefined)
  await failed
  await last
  expect(calls).toEqual(['rejected', 'saved'])
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'final' })
})

afterEach(() => { vi.unstubAllEnvs() })

it('uses a live loopback model without probing or rewriting the saved cloud default', async () => {
  vi.stubEnv('DSH_LOCAL_ONLY', undefined)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  const adapter = new class extends LlmAdapter {
    override async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }()
  ctx.llm.registerAdapter(['openai', 'local', 'qwen4'], adapter)
  ctx.llm.registerConfigurableProviders([
    { provider: 'openai', displayName: 'OpenAI', settingsNs: 'openai', settingsPath: [], defaultBaseURL: 'https://api.openai.com' },
    { provider: 'local', displayName: 'Local', settingsNs: 'local', settingsPath: [] },
    { provider: 'qwen4', displayName: 'Qwen', settingsNs: 'profiles', settingsPath: ['providers', 'qwen4'] },
  ])
  const list = vi.spyOn(ctx.llm, 'listModels')
  const saved = { provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'high' }
  await ctx.plugin(DefaultModel, saved)
  const model = ctx.agentDefaultModel
  expect(model.currentSelection()).toEqual({ provider: '', model: '' })
  const qwen4 = { baseURL: 'http://[::1]:8082/v1', models: [{ id: 'qwen-local' }] }
  ctx.provide('settings', {
    describe: () => [
      { ns: 'local', value: { baseURL: 'https://remote.example', models: [{ id: 'remote' }] } },
      { ns: 'profiles', value: { providers: { qwen4 } } },
    ],
    configure: () => () => {},
  } as never)
  expect(model.currentSelection()).toEqual({ provider: 'qwen4', model: 'qwen-local' })
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'api.openai.com')
  expect(model.currentSelection()).toEqual({ provider: 'qwen4', model: 'qwen-local' })
  qwen4.baseURL = 'https://cloud.example'
  expect(model.currentSelection()).toEqual(saved)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'api.openai.com:8443')
  expect(model.currentSelection()).toEqual({ provider: '', model: '' })
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'api.openai.com:443')
  expect(model.currentSelection()).toEqual(saved)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', undefined)
  expect(model.currentSelection()).toEqual({ provider: '', model: '' })
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  expect(model.currentSelection()).toEqual(saved)
  expect(list).not.toHaveBeenCalled()
})

it.each([' 0 ', 'fAlSe', ' OFF '])('disables the host restriction only on explicit opt-in %j', (value) => {
  vi.stubEnv('DSH_LOCAL_ONLY', value)
  expect(isLocalOnlyMode()).toBe(false)
  expect(isAllowedEgressUrl('https://external.example')).toBe(true)
})

it('requires loopback or a matching host and port even for an unrecognized mode', () => {
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'gateway.example:8000, *.API.EXAMPLE:443 [2001:db8::1]:90')
  vi.stubEnv('DSH_LOCAL_ONLY', 'no')
  expect(isLocalOnlyMode({})).toBe(true)
  expect(isLocalOnlyMode()).toBe(true)
  for (const host of [
    'localhost', 'MOCK.localhost', '127.0.0.1', '127.255.1.10:8084', '[::1]', '[::ffff:127.0.0.2]',
    '[::ffff:7fff:ffff]', 'GATEWAY.example:8000', 'a.b.api.example', '[2001:db8::1]:90',
  ]) expect(isAllowedEgressUrl('https://' + host), host).toBe(true)
  for (const host of [
    '', 'api.example', 'notapi.example', 'notgateway.example', 'gateway.example.evil', 'localhost.external',
    '127.0.0.1.external', '[::ffff:128.0.0.1]', '192.168.0.1', 'localhost@external.example', '0.0.0.0',
    'GATEWAY.example', 'a.b.api.example:80', '[2001:db8::1]', 'user@localhost', 'user:pass@localhost',
  ]) expect(isAllowedEgressUrl('https://' + host), host).toBe(false)
  expect(isAllowedEgressUrl('ftp://localhost')).toBe(false)
})

it('matches HTTPS defaults, explicit ports and proper subdomains', () => {
  vi.stubEnv('DSH_LOCAL_ONLY', '1')
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'api.example.com:8443')
  expect(isAllowedEgressUrl('https://api.example.com')).toBe(false)
  expect(isAllowedEgressUrl('https://api.example.com:8443')).toBe(true)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', 'api.example.com:443')
  expect(isAllowedEgressUrl('https://api.example.com')).toBe(true)
  expect(isAllowedEgressUrl('http://api.example.com')).toBe(false)
  vi.stubEnv('DSH_EGRESS_ALLOW_HOSTS', '*.example.com')
  expect(isAllowedEgressUrl('https://sub.example.com')).toBe(true)
  expect(isAllowedEgressUrl('https://example.com')).toBe(false)
})
