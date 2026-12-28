/**
 * JSONL deletion reservations, ordinary repair, verified removal and recovery.
 * A second backend instance over the same root stands in for another
 * process: kernel `flock` locks conflict between two descriptors even inside
 * one process. Filesystem refusals are injected through the module mocks below.
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionPersistenceNotFoundError,
} from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { brandString } from '@deepseek-ai/dsh-brand'
import * as JsonlSessionPersistence from '../src/index.ts'
import { DELETION_RESIDUE_INFIX, isDeletionResidue, verifiedResidueOwner } from '../src/deletion.ts'
import { generationLogPath, logPath, sessionDir, type JsonlCompression } from '../src/format.ts'
import { LEASE_FILENAME, SessionWriteLease } from '../src/lease.ts'
import { compressZstdFrame } from '../src/zstd.ts'

function barrier() {
  const entered = Promise.withResolvers<undefined>()
  const resume = Promise.withResolvers<undefined>()
  return {
    entered: entered.promise,
    resume: () => { resume.resolve(undefined) },
    wait() {
      entered.resolve(undefined)
      return resume.promise
    },
  }
}

const refuse = vi.hoisted(() => ({
  /** Next rename of a session directory fails EBUSY. */
  rename: false,
  /** Resolves one rename to let a test hold it in flight. */
  renameGate: undefined as Promise<void> | undefined,
  /** Removals of residue directories fail EACCES while set. */
  residueRemoval: false,
  cleanup: undefined as ReturnType<typeof barrier> | undefined,
  read: undefined as ReturnType<typeof barrier> | undefined,
  migration: undefined as ReturnType<typeof barrier> | undefined,
  /** Next lock acquisition (flock, or the Windows semaphore) fails EACCES, a non-contention refusal. */
  flock: false,
}))

const migrations = vi.hoisted(() => ({ prepared: 0 }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const fail = (code: string, syscall: string): never => {
    throw Object.assign(new Error(`${code}: injected ${syscall} refusal`), { code })
  }
  return {
    ...actual,
    open: vi.fn(actual.open),
    stat: vi.fn(actual.stat),
    rename: (async (from: string, to: string) => {
      if (refuse.rename) {
        refuse.rename = false
        fail('EBUSY', 'rename')
      }
      const gate = refuse.renameGate
      refuse.renameGate = undefined
      await gate
      return actual.rename(from, to)
    }) as typeof actual.rename,
    rm: (async (path: string, options?: Parameters<typeof actual.rm>[1]) => {
      if (isDeletionResidue(basename(path)) || verifiedResidueOwner(basename(path)) !== undefined) {
        if (refuse.cleanup !== undefined) await refuse.cleanup.wait()
        if (refuse.residueRemoval) fail('EACCES', 'rm')
      }
      return actual.rm(path, options)
    }) as typeof actual.rm,
  }
})

vi.mock('@deepseek-ai/node-addon-system/flock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/node-addon-system/flock')>()
  return {
    tryLockExclusive: async (fd: number): Promise<void> => {
      if (refuse.flock) {
        refuse.flock = false
        throw Object.assign(new Error('EACCES: injected flock refusal'), { code: 'EACCES' })
      }
      return actual.tryLockExclusive(fd)
    },
  }
})

// Windows locks a named semaphore instead of calling flock; the same flag refuses it.
vi.mock('../src/win32.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/win32.ts')>()
  return {
    ...actual,
    acquireLockHandleWin32: async (path: string): Promise<number> => {
      if (refuse.flock) {
        refuse.flock = false
        throw Object.assign(new Error('EACCES: injected lock refusal'), { code: 'EACCES' })
      }
      return actual.acquireLockHandleWin32(path)
    },
  }
})

vi.mock('../src/generation.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/generation.ts')>()
  return {
    ...actual,
    readStableJsonlFile: async (...args: Parameters<typeof actual.readStableJsonlFile>) => {
      if (refuse.read !== undefined) await refuse.read.wait()
      return actual.readStableJsonlFile(...args)
    },
    prepareJsonlMigration: async (...args: Parameters<typeof actual.prepareJsonlMigration>) => {
      migrations.prepared += 1
      if (refuse.migration !== undefined) await refuse.migration.wait()
      return actual.prepareJsonlMigration(...args)
    },
  }
})

const dirs: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const key of ['read', 'migration', 'cleanup'] as const) {
    refuse[key]?.resume()
    refuse[key] = undefined
  }
  refuse.rename = false
  refuse.renameGate = undefined
  refuse.residueRemoval = false
  refuse.flock = false
  migrations.prepared = 0
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

const id = (raw: string): SessionId => brandString<SessionId>(raw)

function meta(raw: string, cwd = '/work'): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id: id(raw), createdAt: 1_000, cwd, isSeeded: false }
}

const EVENTS: SessionEvent[] = [
  { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
  { type: 'turn/end', seq: SessionSeq(1), time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
]

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-delete-'))
  dirs.push(root)
  return root
}

async function mount(root: string, compression: JsonlCompression = 'none'): Promise<{ ctx: Context; persistence: SessionPersistence }> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root, compression })
  return { ctx, persistence: ctx.sessionPersistence }
}

async function stored(persistence: SessionPersistence, raw: string, cwd = '/work'): Promise<void> {
  const handle = await persistence.create(meta(raw, cwd))
  await handle.append(EVENTS)
  await handle.close()
}

async function readEvents(persistence: SessionPersistence, raw: string): Promise<readonly SessionEvent[]> {
  const reader = await persistence.open(id(raw), 'read')
  try {
    return (await reader.read()).events
  } finally {
    await reader.close()
  }
}

async function removeVerified(persistence: SessionPersistence, raw: string): Promise<void> {
  await using reservation = await persistence.reserveDeletion(id(raw), { verified: true })
  await reservation.delete()
}

function historicalHeader(raw: string, cwd = '/work'): string {
  return JSON.stringify({ type: 'session', version: 0, id: raw, createdAt: 1_000, cwd, delegationDepth: 0 }) + '\n'
}

async function physicalLine(line: string, compression: JsonlCompression): Promise<Buffer> {
  return compression === 'zstd' ? compressZstdFrame(line) : Buffer.from(line)
}

function failLeaseRelease(): void {
  const release = vi.spyOn(SessionWriteLease.prototype, 'release')
  release.mockImplementationOnce(async function (this: SessionWriteLease) {
    release.mockRestore()
    await this.release()
    throw Object.assign(new Error('EIO: injected release failure'), { code: 'EIO' })
  })
}

describe('JSONL session deletion', () => {
  it('reports deletion support', async () => {
    const { persistence } = await mount(await freshRoot())
    expect(persistence.capabilities()).toEqual({ delete: true, verifiedDelete: true })
  })

  it('propagates a lock failure that is not contention, and honors cancellation', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    await stored(persistence, 'refused')
    refuse.flock = true
    await expect(persistence.reserveDeletion(id('refused'))).rejects.toMatchObject({ code: 'EACCES' })
    // The failed reservation dropped its in-process claim.
    const writer = await persistence.open(id('refused'), 'write')
    await writer.close()

    const aborted = AbortSignal.abort(new Error('stop'))
    await expect(persistence.reserveDeletion(id('refused'), { signal: aborted })).rejects.toThrow('stop')
    const late = new AbortController()
    const reserving = persistence.reserveDeletion(id('refused'), { signal: late.signal })
    late.abort(new Error('late'))
    await expect(reserving).rejects.toThrow('late')
  })

  it('refuses a reservation while any writer holds the session', async () => {
    const root = await freshRoot()
    const first = (await mount(root)).persistence
    const second = (await mount(root)).persistence
    await stored(first, 'held')

    const writer = await first.open(id('held'), 'write')
    await expect(first.reserveDeletion(id('held'))).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await expect(second.reserveDeletion(id('held'))).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await writer.close()

    // The refused reservation dropped its claim: the session opens for write again.
    const reopened = await second.open(id('held'), 'write')
    await reopened.close()

    const reservation = await first.reserveDeletion(id('held'))
    await expect(first.reserveDeletion(id('held'))).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await reservation.release()
  })

  it('excludes every writer while reserved and keeps reads working', async () => {
    const root = await freshRoot()
    const first = (await mount(root)).persistence
    const second = (await mount(root)).persistence
    await stored(first, 'reserved')

    const reservation = await first.reserveDeletion(id('reserved'))
    await expect(first.open(id('reserved'), 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await expect(second.open(id('reserved'), 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await expect(first.create(meta('reserved'))).rejects.toBeInstanceOf(SessionAlreadyExistsError)
    await expect(second.create(meta('reserved'))).rejects.toBeInstanceOf(SessionAlreadyExistsError)

    expect(await readEvents(first, 'reserved')).toEqual(EVENTS)
    expect(await readEvents(second, 'reserved')).toEqual(EVENTS)
    expect((await second.stat(id('reserved')))?.header.id).toBe('reserved')
    expect((await second.list()).map(entry => entry.header.id)).toEqual(['reserved'])
    await reservation.release()
  })

  it('leaves the session intact after release', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    await stored(persistence, 'kept')

    const reservation = await persistence.reserveDeletion(id('kept'))
    await reservation.release()
    await reservation.release()
    await expect(reservation.delete()).rejects.toThrow('the deletion reservation is already released')

    const writer = await persistence.open(id('kept'), 'write')
    await writer.append([{ type: 'turn/start', seq: SessionSeq(2), time: 3, data: { turn: 2 } }])
    await writer.close()
    expect((await readEvents(persistence, 'kept')).map(event => event.seq)).toEqual([0, 1, 2])

    {
      await using disposed = await persistence.reserveDeletion(id('kept'))
      expect(disposed).toBeDefined()
    }
    const again = await persistence.open(id('kept'), 'write')
    await again.close()
  })

  it('releases the claim even when the lock release fails', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    await stored(persistence, 'release-fails')
    const reservation = await persistence.reserveDeletion(id('release-fails'))
    failLeaseRelease()
    await expect(reservation.release()).rejects.toMatchObject({ code: 'EIO' })
    const writer = await persistence.open(id('release-fails'), 'write')
    await writer.close()
  })

  it('releases held reservations at unload and reports a release failure', async () => {
    const root = await freshRoot()
    const ctx = new Context()
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const reported = vi.spyOn(ctx.logger, 'error').mockImplementation(() => undefined)
    await stored(ctx.sessionPersistence, 'held-at-unload')
    const reservation = await ctx.sessionPersistence.reserveDeletion(id('held-at-unload'))
    const failure = new Error('release exploded')
    vi.spyOn(reservation, 'release').mockRejectedValue(failure)
    await ctx.fiber.dispose()
    // Cordis contains effect-disposal failures and reports them; the backend's
    // teardown aggregate names the reservation that refused to release.
    const aggregate = reported.mock.calls
      .map((call): unknown => call[0])
      .find((value): value is AggregateError => value instanceof AggregateError)
    expect(aggregate?.message).toContain('session-persistence-jsonl dispose failed')
    expect(aggregate?.errors).toEqual([failure])
  })

  it('deletes every stored generation and forgets the session', async () => {
    const root = await freshRoot()
    const first = (await mount(root)).persistence
    const second = (await mount(root)).persistence
    await stored(first, 'doomed')
    await stored(first, 'neighbor')
    const dir = sessionDir(root, '/work', id('doomed'))
    // A historical generation and a migration temporary sit beside the current log.
    await writeFile(generationLogPath(root, '/work', id('doomed'), 3, 'none'), '{}\n')
    await writeFile(join(dir, '.publish-temp.tmp'), 'partial')
    // Warm the listing and cold-read caches that deletion must drop.
    expect((await first.list()).map(entry => entry.header.id).sort()).toEqual(['doomed', 'neighbor'])
    expect(await readEvents(first, 'doomed')).toEqual(EVENTS)

    const batches: (readonly SessionId[])[] = []
    contexts[0]?.on('session-persistence/flush', (ids) => { batches.push(ids) })
    first.drainFlushed()
    batches.length = 0
    const reservation = await first.reserveDeletion(id('doomed'))
    await reservation.delete()
    expect(existsSync(dir)).toBe(false)
    // Derived indexes learn of the removal through the coalesced flush notification.
    first.drainFlushed()
    expect(batches).toEqual([['doomed']])
    expect((await readdir(dirname(dir))).filter(isDeletionResidue)).toEqual([])

    for (const persistence of [first, second]) {
      expect(await persistence.stat(id('doomed'))).toBeUndefined()
      expect((await persistence.list()).map(entry => entry.header.id)).toEqual(['neighbor'])
      await expect(persistence.open(id('doomed'), 'read')).rejects.toBeInstanceOf(SessionPersistenceNotFoundError)
      await expect(persistence.open(id('doomed'), 'write')).rejects.toBeInstanceOf(SessionPersistenceNotFoundError)
    }
    expect(await readEvents(first, 'neighbor')).toEqual(EVENTS)

    await expect(reservation.delete()).rejects.toThrow('the deletion reservation is already deleted')
    await reservation.release()
    await reservation[Symbol.asyncDispose]()
    // The identity is free again once the directory is gone.
    await stored(second, 'doomed')
    expect(await readEvents(first, 'doomed')).toEqual(EVENTS)
  })

  it('deletes a session with no stored history without touching storage', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)

    const absent = await persistence.reserveDeletion(id('never-stored'))
    await expect(persistence.create(meta('never-stored'))).rejects.toBeInstanceOf(SessionAlreadyExistsError)
    await absent.delete()

    // A created session whose handle closed before materializing never existed.
    const blank = await persistence.create(meta('blank'))
    await blank.close()
    const reservation = await persistence.reserveDeletion(id('blank'))
    await reservation.delete()
    await stored(persistence, 'blank')
  })

  it('keeps the session and the reservation when the rename fails', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    await stored(persistence, 'busy')
    const reservation = await persistence.reserveDeletion(id('busy'))
    refuse.rename = true
    await expect(reservation.delete()).rejects.toMatchObject({ code: 'EBUSY' })
    await expect(persistence.open(id('busy'), 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await reservation.release()
    expect(await readEvents(persistence, 'busy')).toEqual(EVENTS)
  })

  it('refuses a reservation whose stored log names another session', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    await stored(persistence, 'Case-Mismatch')
    const storedDir = sessionDir(root, '/work', id('Case-Mismatch'))
    const aliasDir = sessionDir(root, '/work', id('case-mismatch'))
    // A case-insensitive filesystem resolves the alias to the same directory; a
    // case-sensitive one needs a link to give the same log that second spelling.
    // The header is the only record of which session this log holds.
    if (existsSync(aliasDir)) await rename(storedDir, aliasDir)
    else await symlink(storedDir, aliasDir)

    await expect(persistence.reserveDeletion(id('case-mismatch'))).rejects.toThrow(
      'deletion refused because the stored log names session "Case-Mismatch"',
    )
    // The refusal released the claim and the lock, and the stored log survives.
    await expect(persistence.reserveDeletion(id('case-mismatch'))).rejects.toThrow('deletion refused')
    expect(existsSync(aliasDir)).toBe(true)
  })

  it('keeps the lock until a deletion already in flight finishes', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    await stored(persistence, 'racing')
    const reservation = await persistence.reserveDeletion(id('racing'))
    let openRename: () => void = () => {}
    refuse.renameGate = new Promise<void>((resolve) => { openRename = resolve })

    const deleting = reservation.delete()
    // The rename is in flight; releasing must not hand the lock to another writer.
    const releasing = reservation.release()
    await expect((await mount(root)).persistence.open(id('racing'), 'write'))
      .rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    openRename()
    await Promise.all([deleting, releasing])
    expect(existsSync(sessionDir(root, '/work', id('racing')))).toBe(false)
  })

  it('releases a reservation left behind when the plugin unloads', async () => {
    const root = await freshRoot()
    const { ctx, persistence } = await mount(root)
    await stored(persistence, 'left')
    await persistence.reserveDeletion(id('left'))

    await ctx.fiber.dispose()

    // The kernel lock is free again, so another backend over the same root writes.
    const next = await mount(root)
    const writer = await next.persistence.open(id('left'), 'write')
    await writer.close()
  })

  it('reports residue it cannot remove and removes it at a later listing', async () => {
    const root = await freshRoot()
    const { ctx, persistence } = await mount(root)
    await stored(persistence, 'stuck')
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    refuse.residueRemoval = true

    const reservation = await persistence.reserveDeletion(id('stuck'))
    await reservation.delete()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('remains until a later listing removes it'))
    const project = dirname(sessionDir(root, '/work', id('stuck')))
    expect((await readdir(project)).filter(isDeletionResidue)).toHaveLength(1)
    // Residue is invisible to every lookup.
    expect(await persistence.list()).toEqual([])
    expect(await persistence.stat(id('stuck'))).toBeUndefined()

    expect(warn).toHaveBeenCalledTimes(2)

    // A listing in another process removes it once removal succeeds.
    refuse.residueRemoval = false
    expect(await (await mount(root)).persistence.list()).toEqual([])
    expect((await readdir(project)).filter(isDeletionResidue)).toEqual([])
  })

  it('removes residue that a crash left after the rename', async () => {
    const root = await freshRoot()
    const project = join(root, '_no-cwd')
    const residue = join(project, `abc${DELETION_RESIDUE_INFIX}0123456789ab`)
    await mkdir(join(residue, 'nested'), { recursive: true })
    await writeFile(join(residue, 'nested', 'session.v4.jsonl'), '{}\n')

    expect(await (await mount(root)).persistence.list()).toEqual([])
    expect(existsSync(residue)).toBe(false)
    expect(existsSync(project)).toBe(true)
  })

  it('keeps a copied fork readable after its parent is deleted', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    await stored(persistence, 'parent')
    const marker: SessionEvent = { type: 'session/end-seed', seq: SessionSeq(2), time: 3, data: { inherited: true } }
    const fork = await persistence.create({ ...meta('fork'), isSeeded: true }, {
      inheritedEventCount: SessionLogOffset(2),
      parentSource: { sessionId: id('parent'), endSeq: SessionLogOffset(2), continuation: [marker] },
    })
    await fork.close()

    const reservation = await persistence.reserveDeletion(id('parent'))
    await reservation.delete()
    expect(await readEvents(persistence, 'fork')).toEqual([...EVENTS, marker])
  })

  it('deletes a historical parent without reading its children', async () => {
    const root = await freshRoot()
    const write = async (raw: string, extra: Record<string, unknown>): Promise<void> => {
      const path = generationLogPath(root, undefined, id(raw), 3, 'none')
      await mkdir(dirname(path), { recursive: true })
      const header = { type: 'session', version: 3, id: raw, createdAt: 1, isSeeded: false, delegationDepth: 0, ...extra }
      await writeFile(path, `${JSON.stringify(header)}\n${JSON.stringify({ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } })}\n`)
    }
    await write('old-parent', {})
    await write('old-child', { parentSession: 'old-parent', delegationDepth: 1 })
    const { persistence } = await mount(root)

    const reservation = await persistence.reserveDeletion(id('old-parent'))
    await reservation.delete()
    expect(migrations.prepared).toBe(0)
    expect(await readdir(sessionDir(root, undefined, id('old-child')))).toEqual(['session.v3.jsonl'])
  })
})

describe('verified JSONL deletion ownership', () => {
  it('refuses verification without explicit support and leaves ordinary repair available', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    await stored(persistence, 'repair')
    const path = logPath(root, '/work', id('repair'), 'none')
    await writeFile(path, '{}\n')
    const capability = vi.spyOn(persistence, 'capabilities').mockReturnValue({ delete: true })
    await expect(removeVerified(persistence, 'repair')).rejects.toMatchObject({ code: 'SESSION_DELETE_UNSUPPORTED' })
    capability.mockRestore()
    await expect(removeVerified(persistence, 'repair')).rejects.toMatchObject({ code: 'SESSION_DELETE_UNIDENTIFIED' })
    expect(await readFile(path, 'utf8')).toBe('{}\n')
    const reservation = await persistence.reserveDeletion(id('repair'))
    await reservation.delete()
    expect(existsSync(path)).toBe(false)
  })

  it('distinguishes live writers and other reservations from local readers', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    const peer = (await mount(root)).persistence
    const writer = await persistence.create(meta('held'))
    await expect(removeVerified(persistence, 'held')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await writer.append(EVENTS)
    await expect(removeVerified(peer, 'held')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await writer.close()
    const reader = await persistence.open(id('held'), 'read')
    await expect(removeVerified(persistence, 'held')).rejects.toMatchObject({ code: 'SESSION_DELETE_LOADING' })
    expect((await reader.read()).events).toEqual(EVENTS)
    await reader.close()

    const reservation = await persistence.reserveDeletion(id('held'), { verified: true })
    await expect(removeVerified(persistence, 'held')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await expect(removeVerified(peer, 'held')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await expect(persistence.open(id('held'), 'read')).rejects.toMatchObject({ code: 'SESSION_DELETE_LOADING' })
    await expect(persistence.open(id('held'), 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    expect((await persistence.stat(id('held')))?.header.id).toBe('held')
    expect((await persistence.list()).map(entry => entry.header.id)).toEqual(['held'])
    await stored(persistence, 'independent')
    expect(await readEvents(persistence, 'independent')).toEqual(EVENTS)
    await reservation.release()
    expect(await readEvents(persistence, 'held')).toEqual(EVENTS)
    await removeVerified(persistence, 'held')
  })

  it('blocks conflicting read opens, fork reads and legacy preparation before the lease settles', async () => {
    const { persistence } = await mount(await freshRoot())
    await stored(persistence, 'source')
    const lock = barrier()
    const acquire = SessionWriteLease.acquire.bind(SessionWriteLease)
    vi.spyOn(SessionWriteLease, 'acquire').mockImplementationOnce(async (...args) => {
      await lock.wait()
      return acquire(...args)
    })
    const acquiring = persistence.reserveDeletion(id('source'), { verified: true })
    try {
      const loading = { code: 'SESSION_DELETE_LOADING' }
      await expect(persistence.open(id('source'), 'read')).rejects.toMatchObject(loading)
      await lock.entered
      const backend = persistence as JsonlSessionPersistence.JsonlSessionPersistence
      await expect(backend.prepare(id('source'))).rejects.toMatchObject(loading)
      const marker: SessionEvent = { type: 'session/end-seed', seq: SessionSeq(2), time: 3, data: { inherited: true } }
      await expect(persistence.create({ ...meta('copy'), isSeeded: true }, {
        inheritedEventCount: SessionLogOffset(2),
        parentSource: { sessionId: id('source'), endSeq: SessionLogOffset(2), continuation: [marker] },
      })).rejects.toMatchObject(loading)
    } finally {
      lock.resume()
      await (await acquiring).release()
    }
    await stored(persistence, 'copy')
    expect(await readEvents(persistence, 'source')).toEqual(EVENTS)
  })

  it('refuses an open before handle adoption and a read still running after close', async () => {
    const { persistence } = await mount(await freshRoot())
    await stored(persistence, 'opening')
    const openingGate = barrier()
    refuse.read = openingGate
    const opening = persistence.open(id('opening'), 'read')
    await openingGate.entered
    await expect(removeVerified(persistence, 'opening')).rejects.toMatchObject({ code: 'SESSION_DELETE_LOADING' })
    openingGate.resume()
    const reader = await opening
    // A new revision makes the next read miss the cold memo.
    const writer = await persistence.open(id('opening'), 'write')
    await writer.append([{ type: 'turn/start', seq: SessionSeq(2), time: 3, data: { turn: 2 } }])
    await writer.close()
    const readingGate = barrier()
    refuse.read = readingGate
    const reading = reader.read()
    await readingGate.entered
    await reader.close()
    await expect(removeVerified(persistence, 'opening')).rejects.toMatchObject({ code: 'SESSION_DELETE_LOADING' })
    readingGate.resume()
    expect((await reading).events).toHaveLength(3)
    await removeVerified(persistence, 'opening')
  })

  it('refuses a historical decode until it settles even after its last waiter aborts', async () => {
    const root = await freshRoot()
    const path = generationLogPath(root, '/work', id('decode'), 0, 'none')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, historicalHeader('decode'))
    const { persistence } = await mount(root)
    const controller = new AbortController()
    const decoding = barrier()
    refuse.migration = decoding
    const opening = persistence.open(id('decode'), 'read', { signal: controller.signal })
    await decoding.entered
    controller.abort(new Error('stop waiting'))
    await expect(opening).rejects.toThrow('stop waiting')
    await expect(removeVerified(persistence, 'decode')).rejects.toMatchObject({ code: 'SESSION_DELETE_LOADING' })
    decoding.resume()
    expect(await readEvents(persistence, 'decode')).toEqual([])
    await removeVerified(persistence, 'decode')
    expect(existsSync(path)).toBe(false)
  })

  it('protects a child log while a historical parent migration uses it', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    const write = async (raw: string, extra: Record<string, unknown>): Promise<void> => {
      const path = generationLogPath(root, undefined, id(raw), 3, 'none')
      await mkdir(dirname(path), { recursive: true })
      const header = { type: 'session', version: 3, id: raw, createdAt: 1, isSeeded: false, delegationDepth: 0, ...extra }
      await writeFile(path, JSON.stringify(header) + '\n')
    }
    await write('parent', {})
    await write('child', { origin: 'subagent', parentSession: 'parent', delegationDepth: 1, createdAt: 2 })
    const decoding = barrier()
    refuse.migration = decoding
    const controller = new AbortController()
    const opening = persistence.open(id('parent'), 'read', { signal: controller.signal })
    await decoding.entered
    try {
      await expect(removeVerified(persistence, 'child')).rejects.toMatchObject({ code: 'SESSION_DELETE_LOADING' })
    } finally {
      controller.abort(new Error('dispose parent reader'))
      decoding.resume()
      await expect(opening).rejects.toThrow('dispose parent reader')
    }
  })

  it('releases an uncommitted verified reservation on teardown', async () => {
    const root = await freshRoot()
    const { ctx, persistence } = await mount(root)
    await stored(persistence, 'unloaded')
    const held = await persistence.reserveDeletion(id('unloaded'), { verified: true })
    await ctx.fiber.dispose()
    await expect(held.delete()).rejects.toThrow('already released')
    await removeVerified((await mount(root)).persistence, 'unloaded')
  })

  it('keeps a clean absence reserved, rechecks it before success and permits a later retry', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    const raw = 'absent'
    const empty = sessionDir(root, '/work', id(raw))
    await mkdir(empty, { recursive: true })
    await removeVerified(persistence, raw)
    expect(await readdir(empty)).toEqual([])
    const held = await persistence.reserveDeletion(id(raw), { verified: true })
    await expect(persistence.create(meta(raw))).rejects.toBeInstanceOf(SessionAlreadyExistsError)
    await stored((await mount(root)).persistence, raw)
    await expect(held.delete()).rejects.toMatchObject({ code: 'SESSION_DELETE_CHANGED' })
    expect(await readEvents(persistence, raw)).toEqual(EVENTS)
    await removeVerified(persistence, raw)
    await removeVerified(persistence, raw)
  })
})

describe.each(['none', 'zstd'] as const)('verified generation checks (%s)', (compression) => {
  it.each(['empty', 'ordinary'])('retains subagent ownership under a later %s generation', async (successor) => {
    const root = await freshRoot()
    const { persistence } = await mount(root, compression)
    const raw = 'detached'
    const prior = generationLogPath(root, '/work', id(raw), 3, compression)
    const latest = logPath(root, '/work', id(raw), compression)
    await mkdir(dirname(prior), { recursive: true })
    const child = {
      type: 'session', ...meta(raw), version: 3, origin: 'subagent', parentSession: 'gone', delegationDepth: 1,
    }
    const before = await physicalLine(JSON.stringify(child) + '\n', compression)
    const after = successor === 'empty'
      ? Buffer.alloc(0)
      : await physicalLine(JSON.stringify({ type: 'session', ...meta(raw), delegationDepth: 0 }) + '\n', compression)
    await writeFile(prior, before)
    await writeFile(latest, after)
    for (let attempt = 0; attempt < 2; attempt++) {
      await using held = await persistence.reserveDeletion(id(raw), { verified: true })
      expect(held.hasSubagentOrigin).toBe(true)
    }
    expect(await readFile(prior)).toEqual(before)
    expect(await readFile(latest)).toEqual(after)
    expect(migrations.prepared).toBe(0)
  })

  it.each(['ordinary', 'empty'])('finds a protected parent link below an %s successor only during deletion', async (kind) => {
    const root = await freshRoot()
    const { persistence } = await mount(root, compression)
    const raw = 'historical-child'
    await stored(persistence, raw)
    const child = { type: 'session', ...meta(raw), version: 3, origin: 'subagent', parentSession: 'parent', delegationDepth: 1 }
    const path = generationLogPath(root, '/work', id(raw), 3, compression)
    await writeFile(path, await physicalLine(JSON.stringify(child) + '\n', compression))
    if (kind === 'empty') await writeFile(logPath(root, '/work', id(raw), compression), '')
    const ordinary = await persistence.list()
    expect(ordinary).toHaveLength(kind === 'empty' ? 0 : 1)
    expect(ordinary.some(row => row.header.parentSession === 'parent')).toBe(false)
    const headers = await persistence.listDeletionHeaders!()
    expect(headers).toContainEqual(expect.objectContaining({ id: raw, parentSession: 'parent', origin: 'subagent' }))
    expect(migrations.prepared).toBe(0)
  })

  it('checks all generations without migrating them and forgets the directory at rename', async () => {
    const root = await freshRoot()
    const { ctx, persistence } = await mount(root, compression)
    const raw = 'generations'
    await stored(persistence, raw)
    const historical = generationLogPath(root, '/work', id(raw), 0, compression)
    await writeFile(historical, await physicalLine(historicalHeader(raw), compression))
    await writeFile(join(dirname(historical), '.publish-temp.tmp'), 'interrupted')
    expect(await readEvents(persistence, raw)).toEqual(EVENTS)
    expect(await persistence.list()).toHaveLength(1)
    persistence.drainFlushed()
    const batches: (readonly SessionId[])[] = []
    ctx.on('session-persistence/flush', (ids) => { batches.push(ids) })
    await removeVerified(persistence, raw)
    persistence.drainFlushed()
    expect(batches).toEqual([[raw]])
    expect(migrations.prepared).toBe(0)
    expect(existsSync(dirname(historical))).toBe(false)
    expect(await persistence.stat(id(raw))).toBeUndefined()
    expect(await (await mount(root, compression)).persistence.list()).toEqual([])
  })

  it('refuses a foreign or malformed predecessor beside a readable latest generation', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root, compression)
    await stored(persistence, 'prior')
    const prior = generationLogPath(root, '/work', id('prior'), 0, compression)
    const latest = logPath(root, '/work', id('prior'), compression)
    const before = await readFile(latest)
    for (const [line, reason] of [
      [historicalHeader('foreign'), /does not match header id/],
      [historicalHeader('prior', '/elsewhere'), /cwd identify/],
      ['{}\n', /cannot be parsed/],
      [historicalHeader('prior').replace('"version":0', '"version":1'), /filename identifies v0/],
    ] as const) {
      const bytes = await physicalLine(line, compression)
      await writeFile(prior, bytes)
      await expect(removeVerified(persistence, 'prior')).rejects.toThrow(reason)
      expect(await readFile(prior)).toEqual(bytes)
      expect(await readFile(latest)).toEqual(before)
    }
    await writeFile(prior, await physicalLine(historicalHeader('prior'), compression))
    await removeVerified(persistence, 'prior')
  })

  it('refuses a foreign current header and nonempty partial headers but permits a zero-byte file', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root, compression)
    const current = logPath(root, '/work', id('partial'), compression)
    await mkdir(dirname(current), { recursive: true })
    const header = { type: 'session', ...meta('other'), delegationDepth: 0 }
    const whole = await physicalLine(JSON.stringify(header) + '\n', compression)
    await writeFile(current, whole)
    await expect(removeVerified(persistence, 'partial')).rejects.toThrow(/does not match header id/)
    const torn = whole.subarray(0, whole.length - 1)
    await writeFile(current, torn)
    await expect(removeVerified(persistence, 'partial')).rejects.toMatchObject({ code: 'SESSION_DELETE_UNIDENTIFIED' })
    expect(await readFile(current)).toEqual(torn)
    const malformed = await physicalLine(JSON.stringify({ ...header, delegationDepth: -1 }) + '\n', compression)
    await writeFile(current, malformed)
    await expect(removeVerified(persistence, 'partial')).rejects.toMatchObject({ code: 'SESSION_DELETE_UNIDENTIFIED' })
    expect(await readFile(current)).toEqual(malformed)
    await writeFile(current, '')
    await removeVerified(persistence, 'partial')
    expect(existsSync(current)).toBe(false)
  })

  it('preserves a future generation and rejects a duplicate project or incompatible encoding', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root, compression)
    const raw = 'ambiguous'
    await stored(persistence, raw)
    const future = SESSION_FORMAT_VERSION + 1
    const path = generationLogPath(root, '/work', id(raw), future, compression)
    const header = { type: 'session', ...meta(raw), version: future, delegationDepth: 0 }
    const bytes = await physicalLine(JSON.stringify(header) + '\n', compression)
    await writeFile(path, bytes)
    await expect(removeVerified(persistence, raw)).rejects.toBeInstanceOf(SessionFormatUnsupportedError)
    expect(await readFile(path)).toEqual(bytes)
    await rm(path)
    const duplicate = logPath(root, '/other', id(raw), compression)
    await mkdir(dirname(duplicate), { recursive: true })
    await writeFile(duplicate, '')
    await expect(removeVerified(persistence, raw)).rejects.toThrow(/multiple project directories/)
    await rm(duplicate)
    const incompatible = logPath(root, '/work', id(raw), compression === 'none' ? 'zstd' : 'none')
    await writeFile(incompatible, 'other encoding')
    await expect(removeVerified(persistence, raw)).rejects.toThrow(/configured for compression/)
    expect(await readFile(incompatible, 'utf8')).toBe('other encoding')
    await rm(incompatible)
    await removeVerified(persistence, raw)
  })

  it('revalidates every predecessor on commit and releases the failed reservation', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root, compression)
    const raw = 'recheck'
    await stored(persistence, raw)
    const prior = generationLogPath(root, '/work', id(raw), 0, compression)
    const held = await persistence.reserveDeletion(id(raw), { verified: true })
    const foreign = await physicalLine(historicalHeader('foreign'), compression)
    await writeFile(prior, foreign)
    await expect(held.delete()).rejects.toThrow(/does not match header id/)
    await held.release()
    expect(await readFile(prior)).toEqual(foreign)
    expect(await readEvents(persistence, raw)).toEqual(EVENTS)
    await writeFile(prior, await physicalLine(historicalHeader(raw), compression))
    const retry = await persistence.reserveDeletion(id(raw), { verified: true })
    await rm(prior)
    await expect(retry.delete()).rejects.toMatchObject({ code: 'SESSION_DELETE_CHANGED' })
    await removeVerified(persistence, raw)
  })
})

describe('verified deletion paths and recovery', () => {
  it('refuses a legacy artifact introduced after initial discovery', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    await stored(persistence, 'legacy')
    const project = dirname(sessionDir(root, '/work', id('legacy')))
    const legacy = join(project, 'legacy.jsonl')
    await writeFile(legacy, 'preserve')
    await expect(removeVerified(persistence, 'legacy')).rejects.toThrow(/flat-file layout/)
    expect(await readFile(legacy, 'utf8')).toBe('preserve')
    await rm(legacy)
    await removeVerified(persistence, 'legacy')
  })

  it.each(['sidecar', LEASE_FILENAME, '.publish-temp.tmp'])('preserves %s without a generation across retries', async (entry) => {
    const root = await freshRoot()
    const dir = sessionDir(root, '/work', id('leftover'))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, entry), 'preserve')
    const { persistence } = await mount(root)
    const acquire = vi.spyOn(SessionWriteLease, 'acquire')
    expect(await persistence.stat(id('leftover'))).toBeUndefined()
    for (const backend of [persistence, persistence, (await mount(root)).persistence]) {
      await expect(removeVerified(backend, 'leftover')).rejects.toMatchObject({ code: 'SESSION_DELETE_UNIDENTIFIED' })
      expect(await readdir(dir)).toEqual([entry])
      expect(await readFile(join(dir, entry), 'utf8')).toBe('preserve')
    }
    expect(acquire).toHaveBeenCalledTimes(0)
    await rm(join(dir, entry))
    await removeVerified(persistence, 'leftover')
  })

  it.each([false, true])('refuses linked directories before leasing, including empty junctions (stored %s)', async (populated) => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    const dir = sessionDir(root, '/work', id('linked'))
    const outside = await freshRoot()
    await mkdir(dirname(dir), { recursive: true })
    if (populated) {
      const name = basename(logPath(root, '/work', id('linked'), 'none'))
      await writeFile(join(outside, name), JSON.stringify({ ...meta('linked'), type: 'session', delegationDepth: 0 }) + '\n')
    }
    const before = await readdir(outside)
    await symlink(outside, dir, process.platform === 'win32' ? 'junction' : 'dir')
    const acquire = vi.spyOn(SessionWriteLease, 'acquire')
    await expect(removeVerified(persistence, 'linked')).rejects.toThrow(/not a real directory/)
    expect(acquire).toHaveBeenCalledTimes(0)
    expect(await readdir(outside)).toEqual(before)
    expect(existsSync(dir)).toBe(true)
  })

  it('refuses a non-directory session and a generation that is a directory', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    const dir = sessionDir(root, '/work', id('irregular'))
    await mkdir(dirname(dir), { recursive: true })
    await writeFile(dir, 'preserve')
    await expect(removeVerified(persistence, 'irregular')).rejects.toThrow(/not a real directory/)
    expect(await readFile(dir, 'utf8')).toBe('preserve')
    await rm(dir)
    const path = logPath(root, '/work', id('irregular'), 'none')
    await mkdir(path, { recursive: true })
    await writeFile(join(path, 'sidecar'), 'keep')
    await expect(removeVerified(persistence, 'irregular')).rejects.toThrow(/not a regular file/)
    expect(await readFile(join(path, 'sidecar'), 'utf8')).toBe('keep')
  })

  it.skipIf(process.platform === 'win32').each(['lock', 'generation'])(
    'refuses a FIFO %s without opening it and releases the claim for a retry', async (kind) => {
      const { execFile } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const root = await freshRoot()
      const { persistence } = await mount(root)
      await stored(persistence, 'fifo')
      const log = logPath(root, '/work', id('fifo'), 'none')
      const path = kind === 'lock' ? join(dirname(log), LEASE_FILENAME) : log
      const original = path + '.saved'
      await rename(path, original)
      await promisify(execFile)('mkfifo', [path], { timeout: 2_000 })
      // Keep a regression from blocking a worker thread on the real pipe.
      vi.mocked(open).mockClear()
      await vi.mocked(open).withImplementation(async () => { throw new Error('unexpected FIFO open') }, async () => {
        const operation = kind === 'lock' ? removeVerified(persistence, 'fifo') : persistence.list({ forDeletion: true })
        await expect(operation).rejects.toMatchObject({ code: 'SESSION_DELETE_UNSAFE' })
        expect(open).not.toHaveBeenCalled()
      })
      await rm(path)
      await rename(original, path)
      expect(await readEvents(persistence, 'fifo')).toEqual(EVENTS)
      await removeVerified(persistence, 'fifo')
    },
  )

  it('refuses a generation symlink even when its target has the expected identity', async (context) => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    await stored(persistence, 'linked-file')
    const path = logPath(root, '/work', id('linked-file'), 'none')
    const outside = join(await freshRoot(), 'elsewhere.jsonl')
    await rename(path, outside)
    const before = await readFile(outside)
    try {
      await symlink(outside, path, 'file')
    } catch (error: unknown) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return context.skip()
      throw error
    }
    vi.mocked(open).mockClear()
    vi.mocked(stat).mockClear()
    await expect(persistence.list({ forDeletion: true })).rejects.toMatchObject({ code: 'SESSION_DELETE_UNSAFE' })
    expect(vi.mocked(open).mock.calls.some(([target]) => target === path)).toBe(false)
    expect(vi.mocked(stat).mock.calls.some(([target]) => target === path)).toBe(false)
    await expect(removeVerified(persistence, 'linked-file')).rejects.toThrow(/not a regular file/)
    expect(await readFile(outside)).toEqual(before)
    expect(existsSync(path)).toBe(true)
  })

  it('rolls back cancellation and rename refusal without exposing an older generation', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    await stored(persistence, 'busy')
    const prior = generationLogPath(root, '/work', id('busy'), 0, 'none')
    await writeFile(prior, historicalHeader('busy'))
    const controller = new AbortController()
    const held = await persistence.reserveDeletion(id('busy'), { verified: true, signal: controller.signal })
    controller.abort(new Error('cancel before rename'))
    await expect(held.delete()).rejects.toThrow('cancel before rename')
    refuse.rename = true
    await expect(removeVerified(persistence, 'busy')).rejects.toMatchObject({ code: 'EBUSY' })
    expect(await readEvents(persistence, 'busy')).toEqual(EVENTS)
    expect(await readFile(prior, 'utf8')).toBe(historicalHeader('busy'))
    await removeVerified(persistence, 'busy')
  })

  it('holds the local claim through cleanup, late cancellation, release and teardown', async () => {
    const root = await freshRoot()
    const { ctx, persistence } = await mount(root)
    const raw = 'settling'
    await stored(persistence, raw)
    const controller = new AbortController()
    const held = await persistence.reserveDeletion(id(raw), { verified: true, signal: controller.signal })
    const cleanup = barrier()
    refuse.cleanup = cleanup
    const deleting = held.delete()
    await cleanup.entered
    controller.abort(new Error('too late'))
    const releasing = held.release()
    expect(await persistence.stat(id(raw))).toBeUndefined()
    expect(await persistence.list()).toEqual([])
    await expect(persistence.create(meta(raw))).rejects.toBeInstanceOf(SessionAlreadyExistsError)
    await expect(persistence.open(id(raw), 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await expect(persistence.open(id(raw), 'read')).rejects.toMatchObject({ code: 'SESSION_DELETE_LOADING' })
    const disposing = ctx.fiber.dispose()
    cleanup.resume()
    await Promise.all([deleting, releasing, disposing])
    const next = (await mount(root)).persistence
    await stored(next, raw)
    expect(await readEvents(next, raw)).toEqual(EVENTS)
  })

  it.each([false, true])('preserves verified residue on restart and refuses a retry (release fails %s)', async (releaseFails) => {
    const root = await freshRoot()
    const { ctx, persistence } = await mount(root)
    const raw = 'left-over'
    await stored(persistence, raw)
    const dir = sessionDir(root, '/work', id(raw))
    const project = dirname(dir)
    await writeFile(join(dir, 'sidecar'), 'inspect')
    const report = vi.spyOn(ctx.logger, 'error').mockImplementation(() => undefined)
    const held = await persistence.reserveDeletion(id(raw), { verified: true })
    if (releaseFails) failLeaseRelease()
    refuse.residueRemoval = true
    const outcome = held.delete()
    await expect(outcome).rejects.toMatchObject({ code: 'SESSION_DELETE_INCOMPLETE' })
    if (releaseFails) {
      await expect(outcome).rejects.toMatchObject({ cause: { errors: [{ code: 'EACCES' }, { code: 'EIO' }] } })
    } else {
      await expect(outcome).rejects.toMatchObject({ cause: { code: 'EACCES' } })
    }
    await held.release()
    refuse.residueRemoval = false
    expect(report).toHaveBeenCalledWith(expect.stringContaining('inspect retained session residue'))
    expect(existsSync(dir)).toBe(false)
    const residue = (await readdir(project)).find(entry => verifiedResidueOwner(entry) === raw)
    if (residue === undefined) throw new Error('Missing verified residue')
    const path = join(project, residue)
    // Partial cleanup may already have removed the log by the time another instance restarts.
    await rm(join(path, basename(logPath(root, '/work', id(raw), 'none'))))
    const next = (await mount(root)).persistence
    for (const backend of [persistence, next]) {
      expect(await backend.list()).toEqual([])
      expect(await backend.stat(id(raw))).toBeUndefined()
      await expect(removeVerified(backend, raw)).rejects.toMatchObject({ code: 'SESSION_DELETE_RESIDUE' })
      expect(await readFile(join(path, 'sidecar'), 'utf8')).toBe('inspect')
    }
    await expect(removeVerified(next, raw.toUpperCase())).rejects.toMatchObject({ code: 'SESSION_DELETE_RESIDUE' })
    await rm(path, { recursive: true })
    await removeVerified(next, raw)
  })

  it('distinguishes failed lease release after rename from a failed acquisition', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    await stored(persistence, 'release')
    refuse.flock = true
    await expect(removeVerified(persistence, 'release')).rejects.toMatchObject({ code: 'EACCES' })
    expect(await readEvents(persistence, 'release')).toEqual(EVENTS)
    const held = await persistence.reserveDeletion(id('release'), { verified: true })
    failLeaseRelease()
    await expect(held.delete()).rejects.toMatchObject({ code: 'SESSION_DELETE_INCOMPLETE', cause: { code: 'EIO' } })
    expect(await persistence.stat(id('release'))).toBeUndefined()
    await stored(persistence, 'release')
  })

  it('sweeps only exact ordinary residue names and keeps lookalikes across restart', async () => {
    const root = await freshRoot()
    const project = join(root, '_no-cwd')
    const names = ['abc~deleting-123', 'abc~deleting-0123456789ab-extra', 'bad~id~deleting-0123456789ab']
    for (const entry of names) {
      await mkdir(join(project, entry), { recursive: true })
      await writeFile(join(project, entry, 'sidecar'), 'keep')
    }
    const ordinary = join(project, 'abc~deleting-0123456789ab')
    await mkdir(ordinary)
    const { persistence } = await mount(root)
    await removeVerified(persistence, 'abc')
    expect(await (await mount(root)).persistence.list()).toEqual([])
    expect(existsSync(ordinary)).toBe(false)
    for (const entry of names) expect(await readFile(join(project, entry, 'sidecar'), 'utf8')).toBe('keep')
  })
})
