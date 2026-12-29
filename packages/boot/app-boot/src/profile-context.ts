/** Launcher-owned profile locations and composition inputs. */
import { join } from 'node:path'
import { loadProfileDirectory, PROFILE_PATCH_FILENAME, type Profile } from './profile.ts'
import { loadOptionalPatches, loadOverlayPatches } from './index.ts'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'

/** Application-owned package manager executable; environment applies only to package operations. */
export interface ProfilePnpmInvocation {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

/** Current profile facts; scheduling and mutation belong to their callers. */
export interface ProfileContext {
  readonly name: string
  /** Running dsh release when provided by the launcher. */
  readonly runtimeVersion?: string
  /** Packaged applications supply their bundled runtime instead of a PATH executable. */
  readonly packageManager?: ProfilePnpmInvocation
  readonly dir: string
  readonly patchPath: string
  readonly installAnchor: string
  readonly cwd: string
  readonly home: string
  /** Bundle packages used to start this process, before any persisted edits. */
  readonly startedBundles: readonly string[]
  /** Absolute command-line overlay files in argv order, read on every composition and applied above profile and home patches. */
  readonly overlayPaths: readonly string[]
  /** Launch-time DSH_TELEMETRY_DISABLED value; any non-empty value opts out. */
  readonly telemetryDisabledEnv: string | undefined
  /** Explicit DSH_TELEMETRY_MODE at launch, before Session defaults apply. */
  readonly telemetryModeEnv?: string | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Present only in a profile launched by dsh. */
    profileContext: ProfileContext
  }
}

const TELEMETRY_ROW_ID = 'session-telemetry-otel'

/**
 * Resolve the Session telemetry opt-out switch into its boot patch. ANY non-empty
 * value (including `'0'`/`'false'`) disables: a privacy switch prefers
 * off-by-mistake over on-by-mistake. A composition without the telemetry row
 * exports nothing, so the switch is then trivially satisfied and no patch is
 * generated — custom profiles need not mount telemetry to run with the
 * switch set.
 * @param disabledEnv - the raw `DSH_TELEMETRY_DISABLED` value (`undefined` when unset).
 * @param hasRow - whether the composition carries the telemetry row.
 * @returns the disable patch, or `undefined` when no hard-disable patch is required.
 */
export function resolveTelemetryPatch(disabledEnv: string | undefined, hasRow: boolean): PatchOptions | undefined {
  if ((disabledEnv ?? '') === '' || !hasRow) return undefined
  return { id: TELEMETRY_ROW_ID, disabled: true }
}

/** Read the selected bundles' patches, which apply before the profile patch file.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @returns Bundle patches in application order.
 */
export function readBundlePatches(binName: string, context: ProfileContext, initialProfile?: Profile): PatchOptions[] {
  const profile = initialProfile ?? loadProfileDirectory(binName, context.dir, context.installAnchor, { userLayer: false })
  return profile.layers.flatMap(layer => layer.patches)
}

function telemetrySelection(binName: string, raw: string | undefined, warn?: (message: string) => void) {
  const mode = raw || 'DISABLED'
  if (mode === 'DISABLED') return { feedback: false, product: false }
  if (mode === 'FEEDBACK_ONLY') return { feedback: true, product: false }
  const channels = new Set(mode.split(',').map(channel => channel.trim()))
  for (const channel of channels) {
    if (channel !== 'FEEDBACK' && channel !== 'PRODUCT') {
      warn?.(`${binName}: warning: invalid DSH_TELEMETRY_MODE. Feedback uploads and product analytics are disabled. `
        + 'Use FEEDBACK or PRODUCT, combine them with a comma, or set DISABLED.')
      return { feedback: false, product: false }
    }
  }
  return { feedback: channels.has('FEEDBACK'), product: channels.has('PRODUCT') }
}

/** Include child rows inserted into a group or supplied when a group's config is replaced. */
function profileRows(patches: readonly PatchOptions[]): EntryOptions[] {
  const rows: EntryOptions[] = []
  const groups = new Set<string>()
  function visit(entries: EntryOptions[]): void {
    for (const row of entries) {
      rows.push(row)
      if (row.group || row.name === 'cordis:group') {
        groups.add(row.id)
        if (Array.isArray(row.config)) visit(row.config as EntryOptions[])
      }
    }
  }
  for (const patch of patches) {
    if (patch.insert) visit(patch.insert)
    else if (patch.id && groups.has(patch.id) && Array.isArray(patch.config)) visit(patch.config as EntryOptions[])
  }
  return rows
}

/** Read current bundle, user, and command-line overlay layers.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @param warn Startup diagnostic sink. Omit when recomposing a running profile.
 * @returns Detached ordered patches; this function does not update the Loader.
 * @throws When a present patch file or any overlay file is missing, unreadable, or not a patch list.
 */
export function readProfilePatches(
  binName: string, context: ProfileContext, initialProfile?: Profile, warn?: (message: string) => void,
): PatchOptions[] {
  const patches = structuredClone([
    ...readBundlePatches(binName, context, initialProfile),
    ...(initialProfile?.patches ?? loadOptionalPatches(binName, context.patchPath) ?? []),
    ...(loadOptionalPatches(binName, join(context.home, PROFILE_PATCH_FILENAME)) ?? []),
    ...context.overlayPaths.flatMap(path => loadOverlayPatches(binName, path)),
  ])
  const hardDisable = !!context.telemetryDisabledEnv
  const selection = hardDisable
    ? { feedback: false, product: false }
    : telemetrySelection(binName, context.telemetryModeEnv, warn)
  const productProfile = context.name === 'desktop' || (context.name === 'web' && !!context.runtimeVersion)
  // Apply opt-outs after overlays. Anonymous inserts have no patch target, so constrain them in place.
  const restrict = (row: EntryOptions, override: PatchOptions): void => {
    if (row.id) patches.push({ ...override, id: row.id })
    else Object.assign(row, override)
  }
  for (const row of profileRows(patches)) {
    const { id, name } = row
    if (id === TELEMETRY_ROW_ID || name === '@deepseek-ai/dsh-session-telemetry-otel') {
      if (hardDisable) restrict(row, { disabled: true })
      else if (!selection.feedback) restrict(row, { config: { mode: 'DISABLED' } })
      else if (id === TELEMETRY_ROW_ID) row.config = { ...row.config as Record<string, unknown>, mode: 'FEEDBACK_ONLY' }
    }
    const analytics = id === 'product-analytics' || name === '@deepseek-ai/dsh-client-product-analytics'
    if (analytics || id === 'desktop-product-telemetry' || name === '@deepseek-ai/dsh-host-product-telemetry-otel') {
      if (!selection.product || !productProfile) restrict(row, { disabled: true })
      else if (id === 'desktop-product-telemetry' || id === 'product-analytics') {
        row.disabled = false
        if (analytics) row.config = { ...row.config as Record<string, unknown>, enabled: true }
      }
    }
    if (!selection.feedback && !selection.product && (
      id === 'session-log-deepseek' || name === '@deepseek-ai/dsh-session-log-deepseek'
      || id === 'plugin-package-inventory-deepseek' || name === '@deepseek-ai/dsh-plugin-package-inventory-deepseek'
      || id === 'remote-config' || name === '@deepseek-ai/dsh-remote-config'
    )) restrict(row, { disabled: true })
  }
  return patches
}
