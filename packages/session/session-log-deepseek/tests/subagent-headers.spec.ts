import { afterEach, expect, it, vi } from 'vitest'
import { Context, LoggerLevel } from '@deepseek-ai/cordis'
import { type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import DeepSeekLlmApiExtensionRegistry from '@deepseek-ai/dsh-deepseek-llm-api-extensions'
import { brandString } from '@deepseek-ai/dsh-brand'
import * as SessionLogDeepSeek from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

const hostname = 'api.deepseek.com'

async function harness(enabled?: boolean): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(DeepSeekLlmApiExtensionRegistry)
  await ctx.plugin(SessionLogDeepSeek, enabled === undefined ? {} : { enabled })
  return ctx
}

it('marks only subagent Sessions, even when other Sessions record a parent', async () => {
  const ctx = await harness(true)
  const parent = await createLiveSession(ctx, { id: brandString<SessionId>('subagent-headers-parent') })
  const fork = await createLiveSession(ctx, { id: brandString<SessionId>('subagent-headers-fork'), meta: { parentSession: parent.id } })
  const side = await createLiveSession(ctx, { id: brandString<SessionId>('subagent-headers-side'), meta: { origin: 'side', parentSession: parent.id } })
  for (const sessionId of [parent.id, fork.id, side.id, 'unloaded']) {
    expect(ctx.deepseekLlmApiExtensions.headers({ hostname, sessionId })).toEqual({})
  }
  expect(ctx.deepseekLlmApiExtensions.headers({ hostname })).toEqual({})
})

it.each([
  { enabled: undefined, host: hostname },
  { enabled: false, host: hostname },
  { enabled: true, host: 'localhost' },
  { enabled: true, host: 'api.deepseek.com.example.org' },
])('omits logs and both subagent headers for enabled=$enabled on $host', async ({ enabled, host }) => {
  vi.stubEnv('DSH_SESSION_LOG_ALLOW_CUSTOM_ENDPOINTS', undefined)
  const ctx = await harness(enabled)
  const child = await createLiveSession(ctx, {
    id: brandString<SessionId>('private-child'),
    meta: { origin: 'subagent', parentSession: brandString<SessionId>('private-parent') },
  })
  child.append('turn/start', { turn: 1 })
  const request = { hostname: host, sessionId: child.id }
  expect(ctx.deepseekLlmApiExtensions.headers(request)).toEqual({})
  const result = await ctx.deepseekLlmApiExtensions.prepare({ ...request, body: {}, signal: new AbortController().signal })
  expect(result.fields).toEqual({})
})

it.each([hostname, 'gateway.example'])('sends the offline parent on the allowed host %s after opt-in', async (host) => {
  vi.stubEnv('DSH_SESSION_LOG_ALLOW_CUSTOM_ENDPOINTS', 'gateway.example')
  const ctx = await harness(true)
  const child = await createLiveSession(ctx, {
    id: brandString<SessionId>('subagent-headers-offline-parent'),
    meta: { origin: 'subagent', parentSession: brandString<SessionId>('offline parent') },
  })
  expect(ctx.deepseekLlmApiExtensions.headers({ hostname: host, sessionId: child.id, purpose: 'compaction' })).toEqual({
    'x-deepseek-harness-session-type': 'subagent',
    'x-deepseek-harness-subagent-parent-session-id': 'offline parent',
  })
})

it('keeps the subagent marker when its parent id is absent or cannot be sent verbatim', async () => {
  const ctx = await harness(true)
  const warnings: unknown[][] = []
  ctx.logger.exporter({ levels: { default: LoggerLevel.WARN }, export: (message) => { if (message.type === 'warn') warnings.push(message.args) } })
  for (const [index, parent] of ([undefined, '', ' leading', 'trailing\t', 'a\r\nb', '父'] as const).entries()) {
    const child = await createLiveSession(ctx, {
      id: brandString<SessionId>(`subagent-headers-parent-${String(index)}`),
      meta: { origin: 'subagent', ...parent === undefined ? {} : { parentSession: brandString<SessionId>(parent) } },
    })
    expect(ctx.deepseekLlmApiExtensions.headers({ hostname, sessionId: child.id })).toEqual({ 'x-deepseek-harness-session-type': 'subagent' })
  }
  expect(warnings).toEqual([[
    'deepseek-llm-api-extensions: omitting header "x-deepseek-harness-subagent-parent-session-id" from this request'
    + ' because its value cannot be sent verbatim as an HTTP field value',
  ]])
})
