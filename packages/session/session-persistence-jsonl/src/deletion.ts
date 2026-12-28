/**
 * Deletion reservations for JSONL session directories. A reservation holds
 * the in-process write claim and, for a stored session, the kernel write
 * lock. Deletion first renames the session directory to a sibling residue
 * name, which removes the session from every lookup in one step. Ordinary
 * residue is swept on listing. Verified deletion keeps the claim through
 * cleanup and leaves failed cleanup in a separate namespace for inspection.
 * @module @deepseek-ai/dsh-session-persistence-jsonl/deletion
 */

import { randomBytes } from 'node:crypto'
import { rename, rm } from 'node:fs/promises'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionDeletionReservation } from '@deepseek-ai/dsh-session-persistence'
import { encodeSegment } from './format.ts'
import type { SessionWriteLease } from './lease.ts'

/**
 * Infix of a renamed session directory awaiting removal. `encodeSegment`
 * writes `~` only before four uppercase hexadecimal digits, so no encoded
 * session id contains this infix.
 */
export const DELETION_RESIDUE_INFIX = '~deleting-'

/** Verified residue requires operator review and must never enter the ordinary sweep. */
const VERIFIED_RESIDUE_INFIX = '~verified-deleting-'

/**
 * Identify a verified residue even on a case-insensitive filesystem.
 * @param name - one project directory entry.
 * @returns the encoded session id, or undefined outside the verified residue namespace.
 */
export function verifiedResidueOwner(name: string): string | undefined {
  const marker = name.toLowerCase().lastIndexOf(VERIFIED_RESIDUE_INFIX)
  if (marker < 1 || !/^[a-f0-9]{12}$/i.test(name.slice(marker + VERIFIED_RESIDUE_INFIX.length))) return undefined
  return name.slice(0, marker)
}

/**
 * Whether a directory entry has the exact name produced by ordinary deletion.
 * @param name - one directory entry name inside a project directory.
 * @returns true for an encoded id and a twelve-digit hexadecimal cleanup token.
 */
export function isDeletionResidue(name: string): boolean {
  const marker = name.indexOf(DELETION_RESIDUE_INFIX)
  if (marker < 1 || !/^[a-f0-9]{12}$/.test(name.slice(marker + DELETION_RESIDUE_INFIX.length))) return false
  const encoded = name.slice(0, marker)
  const decoded = encoded.replace(/~([0-9A-F]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
  return encodeSegment(decoded) === encoded
}

/** Checks retained by a verified reservation until the last cancellable step. */
export interface JsonlDeletionVerification {
  /** Whether any canonical header belongs to a subagent. */
  readonly hasSubagentOrigin: boolean
  /** Acquisition signal, also checked immediately before the rename. */
  readonly signal: AbortSignal | undefined
  /** @returns resolution if the directory and every generation still match the reserved history. */
  verify(): Promise<void>
}

/** Backend bookkeeping one reservation updates when it ends. */
export interface JsonlDeletionOwner {
  /**
   * Drop the in-process write claim and release the held kernel lock.
   * @param id - the reserved session.
   * @param lease - the held kernel lock, absent for a session with no directory.
   */
  endReservation(id: SessionId, lease: SessionWriteLease | undefined): Promise<void>
  /**
   * Forget every cached read of a deleted session directory and report the
   * deletion through `session-persistence/flush`.
   * @param id - the deleted session.
   * @param dir - the session directory before its rename.
   */
  forgetDeleted(id: SessionId, dir: string): void
  /**
   * Report residue that a failed removal left for a later listing or manual review.
   * @param path - the residue directory.
   * @param error - the removal failure.
   * @param verified - true for residue requiring manual review.
   */
  reportResidue(path: string, error: unknown, verified?: boolean): void
}

/** {@link SessionDeletionReservation} over one JSONL session directory. */
export class JsonlSessionDeletionReservation implements SessionDeletionReservation {
  /** Whether the reservation found a directory with stored generations. */
  get hasStoredHistory(): boolean {
    return this.dir !== undefined
  }

  /** Includes superseded generations that ordinary metadata reads omit. */
  get hasSubagentOrigin(): boolean {
    return this.verification?.hasSubagentOrigin === true
  }

  private state: 'held' | 'released' | 'deleted' = 'held'
  /** The in-flight deletion; `release` waits for it so the lock outlives the rename. */
  private deleting: Promise<void> | undefined
  private releasing: Promise<void> | undefined

  /**
   * @param owner - backend bookkeeping updated when the reservation ends.
   * @param id - the reserved session.
   * @param dir - the session directory, absent when the session has no stored history.
   * @param lease - the held kernel lock for `dir`.
   * @param verification - checks and cleanup policy for a verified reservation, absent for ordinary repair.
   */
  constructor(
    private readonly owner: JsonlDeletionOwner,
    private readonly id: SessionId,
    private readonly dir: string | undefined,
    private readonly lease: SessionWriteLease | undefined,
    private readonly verification?: JsonlDeletionVerification,
  ) {}

  /**
   * Rename the session directory to residue and remove the residue.
   * @returns settlement after cleanup and release on success.
   * @throws {HarnessError} with `SESSION_DELETE_INCOMPLETE` if verified cleanup or release fails after rename.
   */
  delete(): Promise<void> {
    if (this.state !== 'held') {
      return Promise.reject(/* plain-error: Reusing an ended reservation is a caller defect. */ new Error(
        `session "${this.id}": the deletion reservation is already ${this.state}`,
      ))
    }
    this.deleting ??= this.removeHistory()
    return this.deleting
  }

  private async removeHistory(): Promise<void> {
    const dir = this.dir
    const verification = this.verification
    const infix = verification === undefined ? DELETION_RESIDUE_INFIX : VERIFIED_RESIDUE_INFIX
    let moved: { readonly dir: string; readonly residue: string } | undefined
    try {
      if (verification !== undefined) {
        await verification.verify()
        verification.signal?.throwIfAborted()
      }
      if (dir !== undefined) {
        const residue = `${dir}${infix}${randomBytes(6).toString('hex')}`
        await rename(dir, residue)
        moved = { dir, residue }
      }
    } catch (error: unknown) {
      // Ordinary callers retain ownership on rename failure until explicit release.
      if (verification !== undefined) {
        try {
          await this.releaseHeld()
        } catch (releaseError: unknown) {
          throw /* plain-error: Preserve both failures of the verified reservation. */ new AggregateError(
            [error, releaseError], `Session "${this.id}" deletion and lock release failed`,
          )
        }
      }
      throw error
    }
    this.state = 'deleted'
    if (moved === undefined) return this.owner.endReservation(this.id, this.lease)
    if (verification !== undefined) return this.finishVerifiedRemoval(moved.dir, moved.residue)
    this.owner.forgetDeleted(this.id, moved.dir)
    await this.owner.endReservation(this.id, this.lease)
    try {
      await rm(moved.residue, { recursive: true, force: true })
    } catch (error: unknown) {
      // The session is already gone from every lookup; a later listing removes the residue.
      this.owner.reportResidue(moved.residue, error)
    }
  }

  private async finishVerifiedRemoval(dir: string, residue: string): Promise<void> {
    const failures: unknown[] = []
    try {
      this.owner.forgetDeleted(this.id, dir)
      await rm(residue, { recursive: true, force: true })
    } catch (error: unknown) {
      failures.push(error)
      this.owner.reportResidue(residue, error, true)
    } finally {
      try {
        await this.owner.endReservation(this.id, this.lease)
      } catch (error: unknown) {
        failures.push(error)
      }
    }
    if (failures.length === 0) return
    let cause = failures[0]
    if (failures.length > 1) {
      cause = /* plain-error: Preserve cleanup and lease release failures together. */ new AggregateError(
        failures, 'Removal and lock release failed',
      )
    }
    throw new HarnessError(
      `Session "${this.id}" is no longer visible but cleanup failed. Inspect the store before retrying.`,
      'SESSION_DELETE_INCOMPLETE', { cause },
    )
  }

  private async releaseHeld(): Promise<void> {
    this.state = 'released'
    this.releasing = this.owner.endReservation(this.id, this.lease)
    try {
      await this.releasing
    } finally {
      this.releasing = undefined
    }
  }

  /**
   * Release the reservation without touching the session directory. A
   * deletion already in flight finishes first, so its lock covers the rename.
   * @returns resolution once the claim and lock are released.
   */
  async release(): Promise<void> {
    if (this.deleting !== undefined) {
      try {
        await this.deleting
      } catch (error: unknown) {
        // The delete caller observes the failure. Only an ordinary failed rename still holds a claim.
        void error
      }
    }
    if (this.state === 'held') return this.releaseHeld()
    return this.releasing
  }

  /**
   * Release the reservation; see {@link release}.
   * @returns resolution once released.
   */
  [Symbol.asyncDispose](): Promise<void> {
    return this.release()
  }
}
