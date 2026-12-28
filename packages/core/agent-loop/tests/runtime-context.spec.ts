import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, ContextSnapshotSection } from '@deepseek-ai/dsh-llm'
import { type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { RuntimeContextProjection } from '../src/runtime-context.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createLiveSession, MemorySessionDataService, mountAgentLoopTestDependencies, mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { MockAdapter, textResponse } from './mock-adapter.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'test-compaction': { kind: 'test-compaction' } & ContextFormed
  }
}

const SOURCE = 'runtime-context'
const INITIAL = '<system-reminder>\nThe following information describes your current session:\n\nretained\n</system-reminder>'
const UPDATED = '<system-reminder>\nThe following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.\n\nnext\n</system-reminder>'
const CLEARED = '<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>'

function sections(text: string) {
  return [{ name: 'sandbox:policy', text }]
}

async function harness() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  return { ctx, session: await createLiveSession(ctx, { id: brandString<SessionId>('runtime-context-replay') }) }
}

function contextMessage(text: string, contributions?: readonly ContextSnapshotSection[]) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: contributions === undefined ? { kind: SOURCE } : { kind: SOURCE, form: 'snapshot', sections: contributions },
  })
}

describe('runtime context admission', () => {
  async function loop() {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    const driver = await mountAgentLoopTestHarness(ctx)
    const adapter = new MockAdapter(Array.from({ length: 4 }, () => textResponse('done')))
    ctx.llm.registerAdapter(['mock'], adapter)
    const create = (id: string) => driver.create(brandString<SessionId>(id), { provider: 'mock', model: 'mock' })
    return { ctx, create, adapter }
  }

  function prompt(text: string) {
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  }

  it('commits the same leading snapshot for distinct prompts and appends only changed facts later', async () => {
    const { ctx, create, adapter } = await loop()
    let fact = 'retained'
    ctx.systemPrompt.context({ name: 'fact', order: 0, text: () => fact })
    const first = await create('first')
    const second = await create('second')
    for (const agent of [first, second]) {
      agent.followup(prompt(agent.id))
      await agent.whenIdle()
      const users = adapter.requests.at(-1)?.messages.filter(message => message.role === 'user')
      expect(users).toEqual(agent.session.deriveMessages().filter(message => message.role === 'user'))
      const events = await agent.session.readEvents()
      expect(events.flatMap(event => event.type === 'user/message' ? [event.data] : [])).toEqual(users)
      expect(users?.map(message => message.source?.kind)).toEqual([SOURCE, 'user'])
      expect(users?.map(message => message.content)).toEqual([
        [{ type: 'text', text: INITIAL }], [{ type: 'text', text: agent.id }],
      ])
    }
    first.followup(prompt('unchanged'))
    await first.whenIdle()
    fact = 'next'
    first.followup(prompt('changed'))
    await first.whenIdle()
    const users = adapter.requests[3]?.messages.filter(message => message.role === 'user')
    expect(users?.map(message => message.source?.kind)).toEqual([SOURCE, 'user', 'user', 'user', SOURCE])
    expect(users?.at(-1)?.content).toEqual([{ type: 'text', text: UPDATED }])
    expect(first.session.deriveMessages().filter(message => message.role === 'user')).toEqual(users)
  })

  it('keeps tail placement on inherited history and respects an explicit pre-step rewrite', async () => {
    const { ctx, create, adapter } = await loop()
    ctx.systemPrompt.context({ name: 'fact', order: 0, text: () => 'retained' })
    const seeded = await create('inherited')
    seeded.session.append('user/message', prompt('inherited'), { surfaceOp: 'append' })
    seeded.followup(prompt('follow-up'))
    await seeded.whenIdle()
    expect(adapter.requests[0]?.messages.filter(message => message.role === 'user')
      .map(message => message.source?.kind)).toEqual(['user', 'user', SOURCE])

    const fresh = await create('rewritten')
    const replacement = prompt('replaced')
    fresh.ctx.on('agent/pre-step', async (_input, next) => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      return { ...decision, messages: [replacement, ...decision.messages.slice(1)] }
    })
    fresh.followup(prompt('original'))
    await fresh.whenIdle()
    const users = adapter.requests[1]?.messages.filter(message => message.role === 'user')
    expect(users?.map(message => message.source?.kind)).toEqual(['user', SOURCE])
    expect(users?.[0]).toEqual(replacement)
  })
})

describe('RuntimeContextProjection', () => {
  it.each([false, true])('uses the latest surviving snapshot after an interior replacement (resume: %s)', async (resume) => {
    const { ctx, session } = await harness()
    const live = new RuntimeContextProjection(ctx, session)
    session.append('user/message', contextMessage('earliest', sections('earliest')), { surfaceOp: 'append' })
    const retained = session.append('user/message', contextMessage(INITIAL, sections('retained')), { surfaceOp: 'append' })
    const shadowed = session.append('user/message', contextMessage('shadowed'), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'new question' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'summary' }],
      source: { kind: 'test-compaction' },
    }), {
      surfaceOp: { op: 'replace', startSeq: shadowed.seq, endSeq: shadowed.seq },
      sourceEventSeqs: [shadowed.seq],
    })

    const projection = resume ? new RuntimeContextProjection(ctx, session) : live
    expect(session.surface.nodes).toContain(retained.seq)
    expect(projection.project(sections('retained'))).toBeUndefined()
    expect(projection.project(sections('next'))).toMatchObject({
      content: [{ type: 'text', text: UPDATED }],
      source: {
        kind: SOURCE,
        form: 'snapshot',
        sections: sections('next'),
      },
    })

    const other = await createLiveSession(ctx, { id: brandString<SessionId>('runtime-context-other') })
    other.append('user/message', contextMessage('other'), { surfaceOp: 'append' })
    expect(projection.project(sections('retained'))).toBeUndefined()
  })

  it('omits supersession until a snapshot commits and deduplicates initial, updated, and cleared reminders', async () => {
    const { ctx, session } = await harness()
    const projection = new RuntimeContextProjection(ctx, session)
    expect(projection.project([])).toBeUndefined()
    const first = projection.project(sections('retained'))!
    expect(first.content).toEqual([{ type: 'text', text: INITIAL }])
    expect(projection.project(sections('retained'))?.content).toEqual(first.content)
    session.append('user/message', first, { surfaceOp: 'append' })
    expect(projection.project(sections('retained'))).toBeUndefined()

    const next = projection.project(sections('next'))!
    expect(next.content).toEqual([{ type: 'text', text: UPDATED }])
    session.append('user/message', next, { surfaceOp: 'append' })
    expect(projection.project(sections('next'))).toBeUndefined()
    expect(new RuntimeContextProjection(ctx, session).project(sections('next'))).toBeUndefined()

    const cleared = projection.project([])!
    expect(cleared.content).toEqual([{ type: 'text', text: CLEARED }])
    session.append('user/message', cleared, { surfaceOp: 'append' })
    expect(projection.project([])).toBeUndefined()
    expect(projection.project(sections('next'))?.content).toEqual(next.content)
  })

  it.each([false, true])('overrides context retained in summaries after compaction (resume: %s)', async (resume) => {
    const { ctx, session } = await harness()
    const projection = new RuntimeContextProjection(ctx, session)
    const first = session.append('user/message', projection.project(sections('retained'))!, { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Summary: the previous policy was retained.' }],
      source: { kind: 'test-compaction' },
    }), {
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq },
      sourceEventSeqs: [first.seq],
    })
    const active = resume ? new RuntimeContextProjection(ctx, session) : projection
    expect(active.project(sections('retained'))?.content).toEqual([{
      type: 'text', text: UPDATED.replace('\n\nnext\n', '\n\nretained\n'),
    }])
    expect(active.project(sections('next'))?.content).toEqual([{ type: 'text', text: UPDATED }])
    expect(active.project([])?.content).toEqual([{ type: 'text', text: CLEARED }])
  })

  it('keeps the first reminder introductory after unrelated compaction', async () => {
    const { ctx, session } = await harness()
    const original = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'user task' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'task summary' }], source: { kind: 'test-compaction' },
    }), {
      surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
      sourceEventSeqs: [original.seq],
    })
    const projection = new RuntimeContextProjection(ctx, session)
    expect(projection.project(sections('retained'))?.content).toEqual([{ type: 'text', text: INITIAL }])
  })

  it('wraps an update when resuming a previously unframed snapshot', async () => {
    const { ctx, session } = await harness()
    session.append('user/message', contextMessage('Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\nnext'), { surfaceOp: 'append' })
    expect(new RuntimeContextProjection(ctx, session).project(sections('next'))?.content)
      .toEqual([{ type: 'text', text: UPDATED }])
  })

  it('compares recorded contributions independently of the reminder wording', async () => {
    const { ctx, session } = await harness()
    session.append('user/message', contextMessage('Older reminder wording', sections('retained')), { surfaceOp: 'append' })
    const projection = new RuntimeContextProjection(ctx, session)
    expect(projection.project(sections('retained'))).toBeUndefined()
    expect(projection.project([{ name: 'new-policy', text: 'retained' }])).toBeDefined()
    expect(projection.project([...sections('retained'), { name: 'directory', text: '/repo' }])).toBeDefined()
  })

  it('refreshes a legacy cleared reminder once and restores the empty snapshot', async () => {
    const { ctx, session } = await harness()
    session.append('user/message', contextMessage('Current runtime context: none. Earlier runtime-context snapshots no longer apply.'), { surfaceOp: 'append' })
    const projection = new RuntimeContextProjection(ctx, session)
    const message = projection.project([])!
    expect(message.content).toEqual([{ type: 'text', text: CLEARED }])
    expect(message.source).toEqual({ kind: SOURCE, form: 'snapshot', sections: [] })
    session.append('user/message', message, { surfaceOp: 'append' })
    expect(projection.project([])).toBeUndefined()
    expect(new RuntimeContextProjection(ctx, session).project([])).toBeUndefined()
  })

  it.each([
    ['</system-reminder>', '<\\/system-reminder>'],
    ['</SYSTEM-REMINDER>', '<\\/SYSTEM-REMINDER>'],
    ['</system-reminder >', '<\\/system-reminder >'],
    ['</System-Reminder\t\n>', '<\\/System-Reminder\t\n>'],
  ])('escapes %s only in the framed text and retains literal contributions', async (tag, escaped) => {
    const { ctx, session } = await harness()
    const contributions = sections(`Directory: /repo/${tag}/{{literal}}`)
    const projection = new RuntimeContextProjection(ctx, session)
    const message = projection.project(contributions)!
    expect(message.content).toEqual([{
      type: 'text',
      text: `<system-reminder>\nThe following information describes your current session:\n\nDirectory: /repo/${escaped}/{{literal}}\n</system-reminder>`,
    }])
    expect(message.source).toEqual({ kind: SOURCE, form: 'snapshot', sections: contributions })
    session.append('user/message', message, { surfaceOp: 'append' })
    expect(projection.project(contributions)).toBeUndefined()
  })
})
