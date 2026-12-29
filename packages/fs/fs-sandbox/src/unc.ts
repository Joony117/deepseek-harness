/**
 * Windows may contact a UNC server or NT namespace alias during the first metadata lookup, even for a missing file.
 * @module @deepseek-ai/dsh-fs-sandbox/unc
 */
import { platform as hostPlatform } from 'node:os'
import { FsError } from '@deepseek-ai/dsh-fs'
import { isLocalPathWithBaseAllowed } from '@deepseek-ai/dsh-http-proxy'

/**
 * Check a Windows path before dispatching it to the local filesystem.
 * Delegates to the canonical `@deepseek-ai/dsh-http-proxy` Windows share and device-path allowlist.
 * @param path - Requested path or resolved target spelling.
 * @param cwd - Base for a request that the local backend will expand and resolve.
 * @param platform - Filesystem platform, defaulting to the host.
 * @throws FsError with FS_SANDBOX_DENIED for a UNC host or disallowed device path outside the local-only policy.
 */
export function assertUncAllowed(path: string, cwd?: string, platform: NodeJS.Platform = hostPlatform()): void {
  if (!isLocalPathWithBaseAllowed(path, cwd, process.env, platform)) {
    throw new FsError('Local-only mode blocks this Windows share or device path. Use a local path or an allowed UNC host.', 'FS_SANDBOX_DENIED')
  }
}
