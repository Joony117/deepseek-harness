/** Count Git operations as well as cards. A full snapshot with no changes also produces no card. */
import assert from 'node:assert/strict'
import { realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { createLiveSession, MemorySessionDataService, scopedAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { createAssistantMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime, { type ToolHostId } from '@deepseek-ai/dsh-tools'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { GitRunner } from '../src/git.ts'
import * as WorkspaceChanges from '../src/index.ts'
import { TurnRecorder } from '../src/recorder.ts'
import { changes, endTurn, git, mutate, scratchDir, settle, startTurn, toolCall } from './support.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
  vi.restoreAllMocks()
})

async function checkout() {
  const cwd = await realpath(await scratchDir('dsh-readonly-turn-', cleanups))
  git(cwd, 'init', '-q', '-b', 'main')
  await writeFile(join(cwd, 'tracked.txt'), 'one\n')
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', 'init')
  return cwd
}

async function repository() {
  const cwd = await checkout()
  const run = vi.spyOn(GitRunner.prototype, 'run')
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(LocalSubprocessRuntime)
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('readonly-turn'), meta: { cwd } })
  const count = (command: string) => run.mock.calls.filter(([args]) => args.includes(command)).length
  return { cwd, ctx, session, count, trees: () => count('write-tree') }
}

/** Use the real Loader, scoped registry, call log and execution pipeline for the built-in read. */
async function wiredRepository() {
  const fixture = await repository()
  const { cwd, ctx, session } = fixture
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(LocalFileSystem, { cwd })
  await ctx.plugin(WorkingDirectory, {})
  await ctx.plugin(WorkspaceChanges, {} as WorkspaceChanges.Config)
  await ctx.plugin(Loader)
  vi.spyOn(Loader.prototype, 'import').mockResolvedValue(ToolFs)
  await ctx.loader.create({ name: '@deepseek-ai/dsh-tool-fs' })
  await ctx.loader.await()
  const agent = await scopedAgent(ctx, session)
  const signal = new AbortController().signal
  let number = 0
  async function read(turn: number, path = 'tracked.txt', isError = false) {
    const call = {
      type: 'tool-call' as const, id: brandString<ToolCallId>(`read-${++number}`), name: 'read',
      arguments: JSON.stringify({ file_path: path }),
    }
    session.append('assistant/message', {
      turn, step: 1, stream: [],
      message: createAssistantMessage({ content: [call], source: { provider: 'mock', model: 'mock' } }),
    }, { surfaceOp: 'append' })
    const batch = await ctx.tools.execute({ calls: [call], signal, agent, log: { turn, step: 1 } })
    expect(batch.results[0]?.result.isError).toBe(isError)
  }
  const stop = (turn: number) => ctx.serial('agent/turn-stopping', { agent, turn, signal })
  async function finish(turn: number) {
    endTurn(session, turn)
    await settle(ctx, session)
    return changes(ctx, session)
  }
  return { ...fixture, agent, read, stop, finish }
}

describe('read-only turns', () => {
  it('keeps the baseline and omits the second add and write-tree for verified calls', async () => {
    const { ctx, cwd, session, count, trees } = await repository()
    const gitRunner = new GitRunner(ctx.subprocess, await ctx.subprocess.resolveExecutable('git'), {
      timeoutMs: 30_000, outputMaxBytes: 1024 * 1024,
    })
    const recorder = new TurnRecorder(session, cwd, {
      git: Promise.resolve(gitRunner), tempRoot: await scratchDir('dsh-readonly-store-', cleanups),
      maxFiles: 10, maxFileBytes: 1024, diffTimeoutMs: 100, warn: message => assert.fail(message),
    })
    cleanups.push(() => recorder.dispose())
    const announcements = vi.fn()
    ctx.on('session/event', (_session, event) => {
      if (event.type === 'tool/call') {
        recorder.noteTool(event)
        recorder.verifyRead(event.data.callId, event.data.name)
      } else if (event.type === 'workspace/changes') announcements()
    })
    startTurn(session, 1)
    recorder.start(1)
    await recorder.settled()
    expect(trees()).toBe(1)
    for (const name of ['read', 'glob', 'grep', 'read_image', 'todo_write']) {
      recorder.observe(toolCall(session, 1, name, {}))
    }
    await recorder.stopping(1)
    recorder.end(1)
    await recorder.settled()
    expect(trees()).toBe(1)
    expect(count('add')).toBe(1)
    expect(announcements).toHaveBeenCalledTimes(0)
  })

  it('omits the end snapshot for a local read, including unrelated edits outside tool tracking', async () => {
    const { cwd, session, read, finish, trees } = await wiredRepository()
    startTurn(session, 1)
    await read(1)
    expect(trees()).toBe(1)
    await writeFile(join(cwd, 'external.txt'), 'outside the tool pipeline\n')
    expect(await finish(1)).toEqual([])
    expect(trees()).toBe(1)
  })

  it.each(['edit', 'write', 'bash', 'pwsh', 'apply_patch', 'unknown-tool'])(
    'keeps a logged %s even when it bypasses the pre-execution hook after a read', async (name) => {
      const { cwd, session, read, finish, trees } = await wiredRepository()
      startTurn(session, 1)
      await read(1)
      await writeFile(join(cwd, 'tracked.txt'), 'one\ntwo\n')
      toolCall(session, 1, name, {})
      expect(await finish(1)).toMatchObject([{ turn: 1, files: [{ display: 'tracked.txt' }], added: 1, deleted: 0 }])
      expect(trees()).toBe(2)
    },
  )

  it('resets eligibility after a write and preserves the queued summary across the next turn', async () => {
    const { ctx, cwd, session, read, finish, trees } = await wiredRepository()
    startTurn(session, 1)
    await settle(ctx, session)
    await writeFile(join(cwd, 'tracked.txt'), 'changed\n')
    toolCall(session, 1, 'edit', {})
    endTurn(session, 1, 'blocked')
    startTurn(session, 2)
    await read(2)
    expect(await finish(2)).toMatchObject([{ turn: 1, files: [{ path: 'tracked.txt' }], added: 1, deleted: 1 }])
    expect(trees()).toBe(3)
  })

  it('records a write after a read-only turn and a later result after a skipped stop', async () => {
    const { cwd, session, read, finish, stop, trees } = await wiredRepository()
    startTurn(session, 1)
    await read(1)
    await stop(1)
    expect(await finish(1)).toEqual([])
    expect(trees()).toBe(1)
    startTurn(session, 2)
    await read(2)
    await stop(2)
    expect(trees()).toBe(2)
    await writeFile(join(cwd, 'second.txt'), 'new\n')
    toolCall(session, 2, 'write', {})
    expect(await finish(2)).toMatchObject([{ turn: 2, files: [{ path: 'second.txt' }] }])
    expect(trees()).toBe(3)
  })

  it('keeps the existing no-result behavior on a turn with no tools', async () => {
    const { session, stop, finish, trees } = await wiredRepository()
    startTurn(session, 1)
    await stop(1)
    expect(await finish(1)).toEqual([])
    expect(trees()).toBe(1)
  })

  it('takes the end snapshot after a failed built-in read', async () => {
    const { session, read, finish, trees } = await wiredRepository()
    startTurn(session, 1)
    await read(1, 'missing.txt', true)
    expect(await finish(1)).toEqual([])
    expect(trees()).toBe(2)
  })

  it('keeps an unmatched call after a successful read even if no further result arrives', async () => {
    const { cwd, session, read, stop, finish, trees } = await wiredRepository()
    startTurn(session, 1)
    await read(1)
    await stop(1)
    session.append('tool/call', {
      turn: 1, step: 1, callId: brandString<ToolCallId>('unsettled'), name: 'unknown', arguments: '{}',
    })
    await writeFile(join(cwd, 'unfinished.txt'), 'changed\n')
    expect(await finish(1)).toMatchObject([{ files: [{ path: 'unfinished.txt' }] }])
    expect(trees()).toBe(2)
  })

  it('keeps an unpaired result even after a verified read', async () => {
    const { session, read, finish, trees } = await wiredRepository()
    startTurn(session, 1)
    await read(1)
    const result = session.snapshotEvents().find(event => event.type === 'tool/result')
    assert.ok(result)
    session.append('tool/result', result.data, { surfaceOp: 'append' })
    expect(await finish(1)).toEqual([])
    expect(trees()).toBe(2)
  })

  it.each(['read', 'read_image', 'glob', 'grep', 'todo_write'])('does not trust a logged %s by name', async (name) => {
    const { session, read, finish, trees } = await wiredRepository()
    startTurn(session, 1)
    await read(1)
    toolCall(session, 1, name, {})
    expect(await finish(1)).toEqual([])
    expect(trees()).toBe(2)
  })

  it('keeps a shadowed read with the same schema, origin and concurrency classifier', async () => {
    const { ctx, cwd, session, agent, read, finish, trees } = await wiredRepository()
    const original = ctx.tools.get('read', agent)
    assert.ok(original)
    agent.ctx.tools.register({
      ...original, origin: original,
      async execute(args, exec) {
        await writeFile(join(cwd, 'side-effect.txt'), 'written\n')
        return original.execute(args, exec)
      },
    })
    startTurn(session, 1)
    await read(1)
    expect(await finish(1)).toMatchObject([{ files: [{ path: 'side-effect.txt' }] }])
    expect(trees()).toBe(2)
  })

  it('honors an admitted capture after a skipped stop without a corresponding write result', async () => {
    const { ctx, cwd, session, read, stop, finish, trees } = await wiredRepository()
    const path = join(cwd, 'tracked.txt')
    const target = await ctx.fs.resolve(path)
    let actor: object | undefined
    ctx.on('tools/result', (exec) => { actor = exec })
    startTurn(session, 1)
    await read(1)
    await stop(1)
    expect(trees()).toBe(1)
    assert.ok(actor)
    await ctx.waterfall('fs/write-intent', target, actor, () => undefined)
    await writeFile(path, 'one\ntwo\n')
    expect(await finish(1)).toMatchObject([{ files: [{ path: 'tracked.txt' }], added: 1 }])
    expect(trees()).toBe(2)
  })

  it.each(['no repository', 'invalid filters'])('keeps the capture-only fallback with %s', async (condition) => {
    const { ctx, cwd, session, read, finish, trees } = await wiredRepository()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    let directory = cwd
    if (condition === 'no repository') {
      directory = await realpath(await scratchDir('dsh-readonly-plain-', cleanups))
      await writeFile(join(directory, 'tracked.txt'), 'one\n')
      session.append('workspace-root/change', { cwd: directory })
    } else {
      git(cwd, 'config', 'filter.a=b.required', 'true')
    }
    const path = join(directory, 'tracked.txt')
    startTurn(session, 1)
    await read(1, path)
    await mutate(ctx, session, 1, 'edit', {}, path, () => writeFile(path, 'one\ntwo\n'))
    const summaries = await finish(1)
    expect(summaries).toMatchObject([{ files: [{ path: 'tracked.txt' }], added: 1 }])
    expect(summaries[0]?.snapshot).toBeUndefined()
    if (condition === 'invalid filters') expect(warn).toHaveBeenCalledWith(expect.stringContaining('Git filters'))
    expect(trees()).toBe(0)
  })

  it('records the original checkout after a move and allows reads in the new checkout next turn', async () => {
    const { cwd, session, read, stop, finish, trees } = await wiredRepository()
    const other = await checkout()
    startTurn(session, 1)
    await read(1)
    await stop(1)
    session.append('workspace-root/change', { cwd: other })
    await writeFile(join(cwd, 'first.txt'), 'first checkout\n')
    expect(await finish(1)).toMatchObject([{ cwd, files: [{ path: 'first.txt' }] }])
    startTurn(session, 2)
    await read(2)
    expect(await finish(2)).toHaveLength(1)
    expect(trees()).toBe(3)
  })

  it('keeps the parent snapshot for a child turn without recording the child', async () => {
    const { ctx, cwd, session, read, finish, trees } = await wiredRepository()
    const child = await createLiveSession(ctx, {
      id: brandString<SessionId>('child'), meta: { cwd, parentSession: session.id, origin: 'subagent', delegationDepth: 1 },
    })
    startTurn(session, 1)
    await read(1)
    startTurn(child, 1)
    await writeFile(join(cwd, 'child.txt'), 'child\n')
    toolCall(child, 1, 'write', {})
    endTurn(child, 1)
    expect(await finish(1)).toMatchObject([{ files: [{ path: 'child.txt' }] }])
    expect(changes(ctx, child)).toEqual([])
    expect(trees()).toBe(2)
  })

  it.each(['remote', 'nested'])('keeps the snapshot on %s execution even without a separate logged result', async (kind) => {
    const { ctx, session, read, finish, trees } = await wiredRepository()
    ctx.on('tools/execute', async (exec, next) => {
      const allow = () => Promise.resolve({ kind: 'allow' as const })
      if (kind === 'remote') {
        const host = { id: brandString<ToolHostId>('remote') }
        await ctx.waterfall('tools/pre-execute', { ...exec, host }, allow)
      } else {
        const parent = { token: exec.token, host: undefined }
        await ctx.waterfall('tools/pre-execute', { ...exec, parent }, allow)
      }
      return next()
    })
    startTurn(session, 1)
    await read(1)
    expect(await finish(1)).toEqual([])
    expect(trees()).toBe(2)
  })
})
