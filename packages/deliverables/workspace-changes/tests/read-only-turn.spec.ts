/** Read-only turn skip: spy counts on the git runner show when the end-of-turn snapshot runs. */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as WorkspaceChanges from '../src/index.ts'
import { GitRunner } from '../src/git.ts'
import { TurnRecorder } from '../src/recorder.ts'
import { changes, endTurn, git, scratchDir, settle, startTurn, toolCall } from './support.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
  vi.restoreAllMocks()
})

/** A one-commit repository with a recorder whose git runner counts every command. */
async function repository() {
  const cwd = await scratchDir('dsh-readonly-turn-', cleanups)
  git(cwd, 'init', '-q', '-b', 'main')
  await writeFile(join(cwd, 'tracked.txt'), 'one\n')
  git(cwd, 'add', '-A'); git(cwd, 'commit', '-q', '-m', 'init')
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(LocalSubprocessRuntime)
  const runnerGit = new GitRunner(
    ctx.subprocess, await ctx.subprocess.resolveExecutable('git').catch(() => 'git'),
    { timeoutMs: 30_000, outputMaxBytes: 1024 * 1024 },
  )
  const run = vi.spyOn(runnerGit, 'run')
  const session = ctx.sessions.create(SessionId('readonly-turn'), { meta: { cwd } })
  const recorder = new TurnRecorder(session, cwd, {
    git: Promise.resolve(runnerGit), tempRoot: await scratchDir('dsh-readonly-turn-store-', cleanups),
    maxFiles: 10, maxFileBytes: 1024, diffTimeoutMs: 100,
    warn: (message: string) => { throw new Error(message) },
  })
  const calls = (command: string) => run.mock.calls.filter(([args]) => args.includes(command)).length
  return { cwd, session, recorder, calls }
}

/** A one-commit repository with the fully wired plugin, counting git commands through a prototype spy. */
async function wiredRepository(sessionId: string) {
  const cwd = await scratchDir('dsh-readonly-turn-', cleanups)
  git(cwd, 'init', '-q', '-b', 'main')
  await writeFile(join(cwd, 'tracked.txt'), 'one\n')
  git(cwd, 'add', '-A'); git(cwd, 'commit', '-q', '-m', 'init')
  const run = vi.spyOn(GitRunner.prototype, 'run')
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalFileSystem)
  await ctx.plugin(WorkspaceChanges, {} as WorkspaceChanges.Config)
  const session = ctx.sessions.create(SessionId(sessionId), { meta: { cwd } })
  const writeTrees = () => run.mock.calls.filter(([args]) => args.includes('write-tree')).length
  return { cwd, ctx, session, writeTrees }
}

describe('read-only turn skip', () => {
  it('skips the end-of-turn snapshot when every tracked tool is read-only', async () => {
    const { session, recorder, calls } = await repository()
    startTurn(session, 1)
    recorder.start(1)
    await recorder.settled()
    expect(calls('write-tree')).toBe(1)
    for (const name of ['read', 'glob', 'grep', 'read_image', 'todo_write']) recorder.noteTool(name)
    recorder.observe(toolCall(session, 1, 'read', { file_path: 'tracked.txt' }))
    await recorder.stopping(1)
    expect(calls('write-tree')).toBe(1)
    expect(calls('add')).toBe(1)
    expect(session.snapshotEvents().some(event => event.type === 'workspace/changes')).toBe(false)
    await recorder.dispose()
  })

  for (const name of ['edit', 'write', 'pwsh', 'mystery-tool']) {
    it(`still snapshots and records the diff when ${name} ran`, async () => {
      const { cwd, session, recorder, calls } = await repository()
      startTurn(session, 1)
      recorder.start(1)
      await recorder.settled()
      expect(calls('write-tree')).toBe(1)
      recorder.noteTool(name)
      await writeFile(join(cwd, 'tracked.txt'), 'one\ntwo\n')
      recorder.observe(toolCall(session, 1, name, {}))
      await recorder.stopping(1)
      expect(calls('write-tree')).toBe(2)
      const announced = session.snapshotEvents().find(event => event.type === 'workspace/changes')
      const summary = recorder.summary(announced!.seq)
      expect(summary?.files.map(file => file.display)).toEqual(['tracked.txt'])
      expect(summary?.added).toBe(1)
      expect(summary?.deleted).toBe(0)
      await recorder.dispose()
    })
  }

  it('snapshots a turn whose tool tracking is ambiguous', async () => {
    const { session, recorder, calls } = await repository()
    startTurn(session, 1)
    recorder.start(1)
    await recorder.settled()
    expect(calls('write-tree')).toBe(1)
    // A tool result without a tracked execution leaves the turn ambiguous.
    recorder.observe(toolCall(session, 1, 'read', { file_path: 'tracked.txt' }))
    await recorder.stopping(1)
    expect(calls('write-tree')).toBe(2)
    expect(session.snapshotEvents().some(event => event.type === 'workspace/changes')).toBe(false)
    await recorder.dispose()
  })

  it('snapshots when a mutating tool follows the read-only ones in the same turn', async () => {
    const { cwd, session, recorder, calls } = await repository()
    startTurn(session, 1)
    recorder.start(1)
    await recorder.settled()
    recorder.noteTool('read')
    recorder.observe(toolCall(session, 1, 'read', { file_path: 'tracked.txt' }))
    await recorder.stopping(1)
    expect(calls('write-tree')).toBe(1)
    recorder.noteTool('edit')
    await writeFile(join(cwd, 'tracked.txt'), 'one\ntwo\n')
    recorder.observe(toolCall(session, 1, 'edit', {}))
    await recorder.stopping(1)
    expect(calls('write-tree')).toBe(2)
    const announced = session.snapshotEvents().find(event => event.type === 'workspace/changes')
    expect(recorder.summary(announced!.seq)?.files.map(file => file.display)).toEqual(['tracked.txt'])
    await recorder.dispose()
  })

  it('never skips a later all-read-only turn once a non-read-only tool ran in the Session', async () => {
    const { cwd, session, recorder, calls } = await repository()
    startTurn(session, 1)
    recorder.start(1)
    await recorder.settled()
    expect(calls('write-tree')).toBe(1)
    recorder.noteTool('edit')
    await writeFile(join(cwd, 'tracked.txt'), 'one\ntwo\n')
    recorder.observe(toolCall(session, 1, 'edit', {}))
    await recorder.stopping(1)
    expect(calls('write-tree')).toBe(2)
    startTurn(session, 2)
    recorder.start(2)
    await recorder.settled()
    expect(calls('write-tree')).toBe(3)
    recorder.noteTool('read')
    recorder.observe(toolCall(session, 2, 'read', { file_path: 'tracked.txt' }))
    await recorder.stopping(2)
    expect(calls('write-tree')).toBe(4)
    await recorder.dispose()
  })

  it('counts an ask-approved mutating tool from its logged tool/call event', async () => {
    const { cwd, ctx, session } = await wiredRepository('ask-tool')
    startTurn(session, 1)
    // The read tool travels the execution pipeline; the ask-approved mutation never reaches it.
    await ctx.waterfall('tools/pre-execute', { agent: { session }, name: 'read' } as never, () => Promise.resolve(undefined as never))
    toolCall(session, 1, 'read', { file_path: 'tracked.txt' })
    await writeFile(join(cwd, 'tracked.txt'), 'one\ntwo\n')
    toolCall(session, 1, 'mystery-tool', {})
    endTurn(session, 1)
    await settle(ctx, session)
    const announced = session.snapshotEvents().filter(event => event.type === 'workspace/changes')
    expect(announced.map(event => event.data)).toEqual([{ turn: 1 }])
    expect(changes(ctx, session)[0]?.files.map(file => file.display)).toEqual(['tracked.txt'])
  })

  it('takes exactly one write-tree at turn start and skips the end-of-turn snapshot for a logged read-only turn', async () => {
    const { ctx, session, writeTrees } = await wiredRepository('wiring')
    startTurn(session, 1)
    await settle(ctx, session)
    expect(writeTrees()).toBe(1)
    for (const name of ['read', 'glob', 'grep', 'read_image', 'todo_write']) toolCall(session, 1, name, {})
    endTurn(session, 1)
    await settle(ctx, session)
    expect(writeTrees()).toBe(1)
    expect(session.snapshotEvents().some(event => event.type === 'workspace/changes')).toBe(false)
  })

  for (const name of ['bash', 'pwsh', 'edit', 'write']) {
    it(`${name} is not a read-only tool and keeps the end-of-turn snapshot`, async () => {
      const { session, recorder, calls } = await repository()
      startTurn(session, 1)
      recorder.start(1)
      await recorder.settled()
      expect(calls('write-tree')).toBe(1)
      recorder.noteTool(name)
      recorder.observe(toolCall(session, 1, name, {}))
      await recorder.stopping(1)
      expect(calls('write-tree')).toBe(2)
      expect(session.snapshotEvents().some(event => event.type === 'workspace/changes')).toBe(false)
      await recorder.dispose()
    })
  }

  it('never skips a turn that captured a file even when every tracked tool is read-only', async () => {
    const { cwd, session, recorder, calls } = await repository()
    startTurn(session, 1)
    recorder.start(1)
    await recorder.settled()
    expect(calls('write-tree')).toBe(1)
    recorder.noteTool('read')
    recorder.capture(join(cwd, 'tracked.txt'))
    await recorder.settled()
    recorder.observe(toolCall(session, 1, 'read', { file_path: 'tracked.txt' }))
    await recorder.stopping(1)
    expect(calls('write-tree')).toBe(2)
    await recorder.dispose()
  })
})
