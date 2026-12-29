/**
 * Path-containment mechanics for the filesystem sandbox. Canonical spellings
 * take the fast lexical path; filesystem identity supplies the conservative
 * fallback for alias-equivalent roots such as Windows 8.3 names and casing.
 * @module @deepseek-ai/dsh-fs-sandbox/containment
 */

import type { BigIntStats } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, sep } from 'node:path'
import { fsErrorFromErrno } from '@deepseek-ai/dsh-fs'

const MISSING_CODES: ReadonlySet<NodeJS.ErrnoException['code']> = new Set(['ENOENT', 'ENOTDIR'])

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return MISSING_CODES.has(code)
}

function comparablePath(path: string, caseSensitive: boolean): string {
  return caseSensitive ? path : path.toLowerCase()
}

function isLexicallyUnder(path: string, root: string, caseSensitive: boolean): boolean {
  const comparableTarget = comparablePath(path, caseSensitive)
  const comparableRoot = comparablePath(root, caseSensitive)
  if (comparableTarget === comparableRoot) return true
  const prefix = comparableRoot.endsWith(sep) ? comparableRoot : comparableRoot + sep
  return comparableTarget.startsWith(prefix)
}

async function statIfPresent(path: string): Promise<BigIntStats | undefined> {
  try {
    return await stat(path, { bigint: true })
  } catch (error: unknown) {
    if (isMissing(error)) return undefined
    throw fsErrorFromErrno('stat', path, error)
  }
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

/** Walk the path and its ancestors once, comparing each with every root. */
async function hasIdentityUnder(path: string, roots: readonly BigIntStats[]): Promise<boolean> {
  if (roots.length === 0) return false
  let ancestor = path
  while (true) {
    const info = await statIfPresent(ancestor)
    if (info && roots.some(root => sameIdentity(info, root))) return true
    const parent = dirname(ancestor)
    if (parent === ancestor) return false
    ancestor = parent
  }
}

/**
 * Determine whether a canonical target is a writable root or lies beneath it.
 * The lexical fast path handles normal canonical spellings. When spellings
 * differ, walk the target's existing ancestors and compare filesystem identity
 * with the root; this recognizes Windows long-name/8.3 aliases and casing
 * without weakening containment to a textual approximation.
 * @param path - canonical target key, which may end in a missing suffix.
 * @param root - canonical writable root.
 * @param caseSensitive - whether lexical comparison preserves case; defaults
 *   to the host filesystem convention used by supported platforms.
 * @returns whether the target is the root or a descendant of it.
 * @throws FsError when an ancestor or the root cannot be inspected, coded by the Node errno.
 */
export async function isPathUnder(
  path: string,
  root: string,
  caseSensitive = process.platform !== 'win32',
): Promise<boolean> {
  if (isLexicallyUnder(path, root, caseSensitive)) return true

  const rootInfo = await statIfPresent(root)
  return rootInfo !== undefined && hasIdentityUnder(path, [rootInfo])
}

/**
 * Determine whether a path is one of several roots or lies beneath one, by spelling and filesystem
 * identity as {@link isPathUnder} does. A root that cannot be inspected matches by spelling alone, so one
 * looping link or unreadable directory among the roots does not fail every check.
 * @param path - absolute path, which may end in a missing suffix.
 * @param roots - canonical roots; a missing one is allowed.
 * @returns whether the path is any of the roots or a descendant of one.
 * @throws FsError when an ancestor of the path cannot be inspected, coded by the Node errno.
 */
export async function isPathUnderAny(path: string, roots: readonly string[]): Promise<boolean> {
  const caseSensitive = process.platform !== 'win32'
  if (roots.some(root => isLexicallyUnder(path, root, caseSensitive))) return true
  const infos = await Promise.all(roots.map(root => stat(root, { bigint: true }).catch(() => undefined)))
  return hasIdentityUnder(path, infos.filter(info => info !== undefined))
}
