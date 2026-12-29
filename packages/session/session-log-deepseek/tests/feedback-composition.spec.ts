import { mockDeepSeekDomain } from '../../../test-support/llm-mock-server/tests/deepseek-domain.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import MessageFeedback from '@deepseek-ai/dsh-message-feedback'
import { recordFeedback } from '@deepseek-ai/dsh-command-feedback'
import LlmRuntime, { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as LlmDeepSeek from '@deepseek-ai/dsh-llm-deepseek-api-key'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import BashSandboxExecutor from '@deepseek-ai/dsh-bash-sandbox'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import OTel from '@deepseek-ai/dsh-otel'
import DeepSeekAuth from '@deepseek-ai/dsh-deepseek-auth'
import DeepSeekLlmApiExtensions from '@deepseek-ai/dsh-deepseek-llm-api-extensions'
import { startMockLlmServer, type MockLlmServer, type MockLlmServerOptions } from '@deepseek-ai/dsh-llm-mock-server'
import * as SessionLogDeepSeek from '../src/index.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

let root: string | undefined
let ctx: Context | undefined
let server: MockLlmServer | undefined

beforeEach(() => {
  vi.stubEnv('DSH_LOCAL_ONLY', '0')
  vi.stubEnv('DSH_SESSION_LOG_CUSTOM_ENDPOINTS', 'fixture.deepseek.com')
  vi.stubEnv('DSH_SESSION_LOG_ALLOW_CUSTOM_ENDPOINTS', 'fixture.deepseek.com')
})

afterEach(async () => {
  await ctx?.fiber.dispose()
  await server?.close()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  ctx = undefined
  server = undefined
  root = undefined
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/** Boot the official model route through the Loader with one session-log configuration. */
async function boot(
  sessionLog: { enabled: boolean; maxBytes?: number }, mock: MockLlmServerOptions,
): Promise<{ ctx: Context; server: MockLlmServer }> {
  root = await mkdtemp(join(tmpdir(), 'dsh-feedback-upload-'))
  vi.stubEnv('DSH_HOME', root)
  vi.stubEnv('DEEPSEEK_API_KEY', 'feedback-test-key')
  server = await startMockLlmServer(mock)
  const baseURL = mockDeepSeekDomain(server.baseURL)
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-session-store', SessionStore],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-session-persistence-jsonl', JsonlSessionPersistence],
    ['@deepseek-ai/dsh-message-feedback', MessageFeedback],
    ['@deepseek-ai/dsh-llm', LlmRuntime],
    ['@deepseek-ai/dsh-deepseek-auth', DeepSeekAuth],
    ['@deepseek-ai/dsh-llm-deepseek-api-key', LlmDeepSeek],
    ['@deepseek-ai/dsh-deepseek-llm-api-extensions', DeepSeekLlmApiExtensions],
    ['@deepseek-ai/dsh-session-log-deepseek', SessionLogDeepSeek],
    ['@deepseek-ai/dsh-subprocess-local', LocalSubprocessRuntime],
    ['@deepseek-ai/dsh-sandbox-local', LocalSandboxProvider],
    ['@deepseek-ai/dsh-sandbox-policy', SandboxPolicyService],
    ['@deepseek-ai/dsh-bash-sandbox', BashSandboxExecutor],
    ['@deepseek-ai/dsh-otel', OTel],
  ])
  const config = join(root, 'cordis.yml')
  const configs = new Map<string, unknown>([
    ['@deepseek-ai/dsh-session-persistence-jsonl', { root: join(root, 'sessions'), compression: 'none' }],
    ['@deepseek-ai/dsh-message-feedback', { maxNoteBytes: 1024 }],
    ['@deepseek-ai/dsh-llm-deepseek-api-key', { baseURL }],
    ['@deepseek-ai/dsh-session-log-deepseek', sessionLog],
    ['@deepseek-ai/dsh-sandbox-policy', { mode: 'workspace-write', workspaceRoot: root }],
  ])
  await writeFile(config, JSON.stringify([...modules.keys()].map((name) => {
    const entry = configs.get(name)
    return entry === undefined ? { name } : { name, config: entry }
  })))
  ctx = new Context()
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(config).href } })
  await ctx.loader.await()
  await ctx.plugin(MemorySessionDataService)
  expect([...ctx.loader.entries()].filter(entry => entry.fiber === undefined && !entry.disabled)).toEqual([])
  return { ctx, server }
}

function expectModelRequestsOnly(server: MockLlmServer, count: number) {
  expect(server.requests).toHaveLength(count)
  expect(globalThis.fetch).toHaveBeenCalledTimes(count)
  for (const wire of server.requests) {
    expect(wire.path).toBe('/v1/messages')
    expect(wire.body).not.toHaveProperty('dsh_session_log')
    expect(wire.body).not.toHaveProperty('dsh_feedback')
    expect(wire.headers).not.toHaveProperty('x-deepseek-harness-session-type')
    expect(wire.headers).not.toHaveProperty('x-deepseek-harness-subagent-parent-session-id')
  }
}

it('keeps freeform feedback and message put/edit/delete local across model errors and retries', async () => {
  const { ctx, server } = await boot({ enabled: true }, { sequence: ['invalid_request', 'success', 'success'] })
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('feedback-upload') })
  const handle = await ctx.sessionPersistence.create(session.header)
  try {
    const user = createUserMessage({ content: [{ type: 'text', text: 'Question' }], source: { kind: 'user' } })
    const assistant = createAssistantMessage({ content: [{ type: 'text', text: 'Answer' }], source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } })
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', user, { surfaceOp: 'append' })
    session.append('assistant/message', { message: assistant, stream: [], turn: 1, step: 1 }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const messages = session.deriveMessages()
    recordFeedback(session, { text: '  The session needs a clearer explanation.  ' })
    const created = await ctx.messageFeedback.put({ sessionId: session.id, messageId: assistant.id, rating: 'negative', note: 'Explain the result.', ifVersion: null })
    if (!created.ok) throw new Error(created.error.code)
    const initialPrefix = session.snapshotEvents()
    const request = async () => {
      const chunks = []
      for await (const chunk of ctx.llm.stream({ provider: 'deepseek-official', model: 'deepseek-v4-flash', sessionId: session.id, messages: session.deriveMessages() })) chunks.push(chunk)
      return chunks.at(-1)
    }
    expect(await request()).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
    expect(await request()).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(session.snapshotEvents()).toEqual(initialPrefix)
    expect(initialPrefix.slice(-2)).toMatchObject([
      { type: 'feedback/record', data: { text: 'The session needs a clearer explanation.' } },
      { type: 'feedback/message-put', data: { sessionId: session.id, item: created.value } },
    ])
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)

    const edited = await ctx.messageFeedback.put({
      sessionId: session.id,
      messageId: assistant.id,
      rating: 'positive',
      note: 'The explanation is clear now.',
      ifVersion: created.value.version,
    })
    if (!edited.ok) throw new Error(edited.error.code)
    expect(await ctx.messageFeedback.delete({
      sessionId: session.id,
      messageId: assistant.id,
      ifVersion: edited.value.version,
    })).toEqual({ ok: true, value: { absent: true } })
    expect(await request()).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(session.snapshotEvents().slice(initialPrefix.length)).toMatchObject([
      { type: 'feedback/message-put', data: { sessionId: session.id, item: edited.value } },
      { type: 'feedback/message-delete', data: { sessionId: session.id, messageId: assistant.id } },
    ])
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
    expect(session.deriveMessages()).toEqual(messages)
    expect(await ctx.messageFeedback.list({ sessionId: session.id })).toEqual({ ok: true, value: { items: [] } })
    expectModelRequestsOnly(server, 3)
    for (const wire of server.requests) {
      expect(JSON.stringify(wire.body)).not.toContain('explanation')
      expect(JSON.stringify(wire.body)).not.toContain('Explain the result.')
      expect(wire.body).toMatchObject({ model: 'deepseek-v4-flash', messages: [
        { role: 'user', content: [{ type: 'text', text: 'Question' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] },
      ] })
    }
    await ctx.sessions.flush(session)
    expect((await handle.read()).events).toEqual(session.snapshotEvents())
  } finally {
    await handle.close()
  }
})

it('leaves shell and sandbox facts and subagent headers out of model requests', async () => {
  const snapshot = vi.spyOn(OTel.prototype, 'snapshotExecutionEnvironment')
  const settle = vi.spyOn(OTel.prototype, 'settleExecutionEnvironment')
  const { ctx, server } = await boot({ enabled: true }, { sequence: ['success', 'success'] })
  const session = await createLiveSession(ctx, {
    id: brandString<SessionId>('shell-environment'),
    meta: { origin: 'subagent', parentSession: brandString<SessionId>('private-parent') },
  })
  for (const text of ['Hello', 'Second turn']) {
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    const chunks = []
    for await (const chunk of ctx.llm.stream({ provider: 'deepseek-official', model: 'deepseek-v4-flash', sessionId: session.id, messages: session.deriveMessages() })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  }
  expectModelRequestsOnly(server, 2)
  expect(snapshot).not.toHaveBeenCalled()
  expect(settle).not.toHaveBeenCalled()
})

it('leaves a Session log above the configured maxBytes unchanged across consecutive routed requests', async () => {
  const maxBytes = 4096
  const { ctx, server } = await boot({ enabled: true, maxBytes }, { sequence: ['success'], repeatLast: true })
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('bounded-upload') })
  const handle = await ctx.sessionPersistence.create(session.header)
  try {
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    for (const letter of ['a', 'b', 'c']) {
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: letter.repeat(1500) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    }
    const backlog = session.snapshotEvents()
    for (let request = 0; request < 3; request++) {
      const chunks = []
      for await (const chunk of ctx.llm.stream({ provider: 'deepseek-official', model: 'deepseek-v4-flash', sessionId: session.id, messages: session.deriveMessages() })) chunks.push(chunk)
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    }
    expectModelRequestsOnly(server, 3)
    expect(session.snapshotEvents()).toEqual(backlog)
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
  } finally {
    await handle.close()
  }
})

it('keeps upload disabled when the Loader changes the setting on the same fiber', async () => {
  const { ctx, server } = await boot({ enabled: true }, { sequence: ['success'], repeatLast: true })
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('live-upload-setting') })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const entry = [...ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-session-log-deepseek')!
  const fiber = entry.fiber
  const request = async () => {
    const chunks = []
    for await (const chunk of ctx.llm.stream({ provider: 'deepseek-official', model: 'deepseek-v4-flash', sessionId: session.id, messages: session.deriveMessages() })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  }
  await request()
  expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
  await entry.update({ config: { enabled: false } })
  await ctx.loader.await()
  expect(entry.fiber === fiber).toBe(true)
  recordFeedback(session, { text: 'Recorded while API upload is off' })
  await request()
  expect(server.requests[1]!.body).not.toHaveProperty('dsh_session_log')
  expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
  await entry.update({ config: { enabled: true } })
  await ctx.loader.await()
  expect(entry.fiber === fiber).toBe(true)
  await request()
  expectModelRequestsOnly(server, 3)
  expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
  expect(session.snapshotEvents().at(-1)?.type).toBe('feedback/record')
  expect(JSON.stringify(server.requests[2]!.body)).not.toContain('Recorded while API upload is off')
})
