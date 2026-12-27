/**
 * Combines Git snapshots and file-tool captures for each top-level turn. Verified read-only turns
 * omit the final snapshot. Only the turn number enters the Session log. Comparisons expire with the Session.
 * @see [Understand the implementation](../README.md#understand-the-implementation)
 */
import { homedir, tmpdir } from 'node:os'
import { type Context, type Fiber, FiberState, withProps } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import { GitRunner } from './git.ts'
import { TurnRecorder } from './recorder.ts'
import type { WorkspaceChanges } from './types.ts'

export type {
  WorkspaceChangedFile, WorkspaceChanges, WorkspaceChangesSummary, WorkspaceDiffHunk, WorkspaceFileDiff,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Per-turn changed-file summaries and comparisons of live Sessions. */
    workspaceChanges: WorkspaceChanges
  }
}

/** Stable Loader identity. */
export const name = 'workspace-changes'

/** Services used to run git, resolve mutation targets, and observe turns. */
export const inject = ['subprocess', 'fs']

/** Snapshot, capture, and comparison bounds. Invalid values fail plugin load. */
export interface Config {
  /** Milliseconds one git command may run before the turn's record is abandoned. */
  timeoutMs: number
  /** Bytes of git output retained per command; a larger diff listing abandons the record. */
  outputMaxBytes: number
  /** Maximum files carried by one summary; `total` still reports the complete count. */
  maxFiles: number
  /**
   * Bytes a file may hold to be captured around a file-tool edit or read from a snapshot for its comparison.
   * A larger file gets no comparison; one captured around a file-tool edit is also listed without counts.
   */
  maxFileBytes: number
  /** Milliseconds a line comparison may run before it degrades to whole-file replacement. */
  diffTimeoutMs: number
}

/** Schemastery validation for {@link Config}. */
export const Config: z<Config> = z.object({
  timeoutMs: z.number().default(3_000),
  outputMaxBytes: z.number().default(8 * 1024 * 1024),
  maxFiles: z.number().default(500),
  maxFileBytes: z.number().default(2 * 1024 * 1024),
  diffTimeoutMs: z.number().default(100),
})

/** The Loader is optional. A programmatic plugin has no package identity to check. */
function loaderEntry(fiber: Fiber & { entry?: { options: { name: string }; moduleNamespace: unknown; fiber?: Fiber } }) {
  return fiber.entry
}

/** Cordis service lookups can return any value. Only the registration method is needed here. */
function hasRegister(value: unknown): value is Pick<Context['tools'], 'register'> {
  return typeof value === 'object' && value !== null && 'register' in value && typeof value.register === 'function'
}

const readProviders = new Map([
  ['read', 'tool-fs'], ['read_image', 'tool-fs'], ['glob', 'tool-fs-search'], ['grep', 'tool-fs-search'],
  ['todo_write', 'tool-todo'],
])

// Optional plugins can report activity in the parent log without a top-level tool execution.
const otherActivity = new Set([
  'subagent/catalog', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch', 'environment/change',
  'job/registered', 'job/settled', 'hook/invoked', 'hook/result',
])

/**
 * The registry exposes the resolved definition but not its owner. Observe registration only while a
 * built-in provider loads. Keep the original definition, execution function and disposer identities.
 * Registrations that predate this observer, and copies made by other registries, stay unverified.
 */
function observeReadProviders(ctx: Context) {
  const reads = new WeakMap<ToolDefinition, { name: string; execute: ToolDefinition['execute']; signal: AbortSignal }>()
  const observing = new WeakMap<Fiber, () => void>()
  ctx.on('internal/status', (fiber, previous) => {
    if (previous === FiberState.LOADING) {
      observing.get(fiber)?.()
      observing.delete(fiber)
    }
    if (fiber.state !== FiberState.LOADING || ctx.fiber.signal.aborted) return
    const entry = loaderEntry(fiber)
    if (entry === undefined) return
    // read_image registers in the attachment service injection under tool-fs.
    const image = fiber.parent.fiber.runtime?.name === 'tool-fs' && Object.hasOwn(fiber.inject, 'attachments')
    const owner = image ? fiber.parent.fiber : fiber
    const provider = owner.runtime?.name
    if (provider !== 'tool-fs' && provider !== 'tool-fs-search' && provider !== 'tool-todo') return
    if (entry.options.name !== `@deepseek-ai/dsh-${provider}`) return
    observing.set(fiber, ctx.on('internal/get', (caller, key, _error, next): unknown => {
      const tools: unknown = next()
      if (key !== 'tools' || caller.fiber !== fiber || entry.fiber?.ctx.fiber !== owner || !hasRegister(tools)) return tools
      const module = entry.moduleNamespace
      if (typeof module !== 'object' || module === null || !('apply' in module) || module.apply !== owner.runtime?.callback) return tools
      return withProps(tools, {
        register(tool: ToolDefinition) {
          const name = tool.name
          if (readProviders.get(name) !== provider || image !== (name === 'read_image')) return tools.register(tool)
          // oxlint-disable-next-line typescript/unbound-method -- compared by identity, never invoked here
          const execute = tool.execute
          const dispose = tools.register(tool)
          reads.set(tool, { name, execute, signal: fiber.signal })
          return dispose
        },
      })
    }))
  })
  return ({ definition, name }: ToolExecution): boolean => {
    if (definition === undefined) return false
    const read = reads.get(definition)
    return read !== undefined && !read.signal.aborted && read.name === name
      && definition.name === name && read.execute === definition.execute
  }
}

/**
 * Resolve the git executable once. On macOS the Xcode stub at `/usr/bin/git`
 * opens an installer dialog instead of running, so it counts as absent until
 * developer tools are selected.
 * @param ctx - subprocess capability.
 * @param signal - plugin lifetime.
 * @returns the executable path, or null when git is unavailable.
 */
async function resolveGit(ctx: Context, signal: AbortSignal): Promise<string | null> {
  let executable: string
  try {
    executable = await ctx.subprocess.resolveExecutable('git', undefined, signal)
  } catch {
    return null
  }
  if (process.platform !== 'darwin' || executable !== '/usr/bin/git') return executable
  const probe = ctx.subprocess.spawn({
    argv: ['/usr/bin/xcode-select', '-p'], cwd: homedir(),
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } }, graceMs: 1_000, signal,
  })
  const outcome = await probe.done.catch(() => ({ exitCode: null }))
  return outcome.exitCode === 0 ? executable : null
}

/**
 * Observe top-level turns of every Session with a working directory, capture
 * file-tool edits, announce change summaries, and serve them with their
 * comparisons as `workspaceChanges`.
 * @param ctx - host context with `subprocess` and `fs`.
 * @param config - validated bounds.
 */
export function apply(ctx: Context, config: Config): void {
  for (const [field, value] of [
    ['timeoutMs', config.timeoutMs], ['outputMaxBytes', config.outputMaxBytes], ['maxFiles', config.maxFiles],
    ['maxFileBytes', config.maxFileBytes], ['diffTimeoutMs', config.diffTimeoutMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`workspace-changes requires a positive integer ${field}`)
  }
  const lifetime = new AbortController()
  const recorders = new Map<Session, TurnRecorder>()
  const mutations = new WeakMap<object, TurnRecorder>()
  const byId = new Map<SessionId, TurnRecorder>()
  const isKnownRead = observeReadProviders(ctx)
  const children = new Set<Session>()
  const parentOf = (child: Session) => {
    const id = child.header.parentSession
    return id === undefined ? undefined : byId.get(id)
  }
  const forget = (session: Session): Promise<void> => {
    const recorder = recorders.get(session)
    children.delete(session)
    recorders.delete(session)
    byId.delete(session.id)
    return recorder?.dispose() ?? Promise.resolve()
  }
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.all([...recorders.keys()].map(forget))
  })
  const service: WorkspaceChanges = {
    summary: (sessionId, seq) => byId.get(sessionId)?.summary(seq),
    diff: (sessionId, seq, index, signal) => byId.get(sessionId)?.diff(seq, index, signal) ?? Promise.resolve(undefined),
  }
  ctx.provide('workspaceChanges', service)
  let runner: Promise<GitRunner | null> | undefined
  const gitRunner = (): Promise<GitRunner | null> => {
    runner ??= resolveGit(ctx, lifetime.signal).then((executable) => {
      if (executable === null) {
        ctx.logger.info('workspace-changes: git is unavailable; only file-tool edits are summarized')
        return null
      }
      return new GitRunner(ctx.subprocess, executable, { timeoutMs: config.timeoutMs, outputMaxBytes: config.outputMaxBytes })
    })
    return runner
  }
  const recorderFor = (session: Session, original: string): TurnRecorder => {
    let recorder = recorders.get(session)
    if (recorder === undefined) {
      // The Session's directory now; `workspace-root/change` events report later moves.
      recorder = new TurnRecorder(session, ctx.get('workingDirectory')?.get(session) ?? original, {
        git: gitRunner(), tempRoot: tmpdir(), maxFiles: config.maxFiles,
        maxFileBytes: config.maxFileBytes, diffTimeoutMs: config.diffTimeoutMs,
        warn: (message) => { ctx.logger.warn(message) },
      })
      recorders.set(session, recorder)
      byId.set(session.id, recorder)
    }
    return recorder
  }
  ctx.on('session/event', (session, event) => {
    const { origin, delegationDepth, cwd } = session.header
    if (origin === 'subagent' || (delegationDepth ?? 0) > 0) {
      if (event.type === 'turn/start') children.add(session)
      if (event.type === 'turn/end') children.delete(session)
      const parent = parentOf(session)
      if (parent !== undefined) {
        parent.requireSnapshot()
      } else {
        // A nested or detached child may have no recorded direct parent.
        for (const recorder of recorders.values()) recorder.requireSnapshot()
      }
      return
    }
    if (event.type === 'turn/start') {
      if (cwd === undefined) return
      const recorder = recorderFor(session, cwd)
      recorder.start(event.data.turn)
      if (ctx.get('workingDirectory')?.host(session) !== undefined) recorder.requireSnapshot()
      for (const child of children) {
        const parent = parentOf(child)
        if (parent === undefined || parent === recorder) recorder.requireSnapshot()
      }
      return
    }
    if (event.type === 'workspace-root/change') recorders.get(session)?.moveTo(event.data.cwd)
    else if (event.type === 'tool/call') recorders.get(session)?.noteTool(event)
    else if (event.type === 'tool/result') recorders.get(session)?.observe(event)
    else if (event.type === 'turn/end') recorders.get(session)?.end(event.data.turn)
    else if (otherActivity.has(event.type)) recorders.get(session)?.requireSnapshot()
  })
  ctx.on('session/disposed', (session) => { void forget(session) })
  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    await recorders.get(agent.session)?.stopping(turn)
  })
  const capture = async (target: FsTarget, actor: object | undefined): Promise<void> => {
    const recorder = actor === undefined ? undefined : mutations.get(actor)
    if (recorder === undefined) return
    recorder.capture(ctx.fs.processPath(target))
    await recorder.settled()
  }
  ctx.on('fs/write-intent', async (target, actor, next) => {
    const intent = await next()
    await capture(target, actor)
    return intent
  }, { prepend: true })
  ctx.on('fs/edit-intent', async (target, actor, next) => {
    const intent = await next()
    await capture(target, actor)
    return intent
  }, { prepend: true })
  ctx.on('fs/delete-intent', async (target, actor, next) => {
    const intent = await next()
    await capture(target, actor)
    return intent
  }, { prepend: true })
  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec.agent?.session
    const current = session === undefined ? undefined : recorders.get(session)
    if (exec.host !== undefined || exec.parent !== undefined || exec.rootCallId !== exec.callId
      || (exec.name && !isKnownRead(exec))) current?.requireSnapshot()
    // A call bound to a non-local host mutates that host's files, not the Session directory.
    const recorder = exec.host === undefined ? current : undefined
    if (recorder !== undefined) {
      mutations.set(exec, recorder)
      await recorder.settled()
    }
    return next()
  })
  ctx.on('tools/result', (exec, result) => {
    const session = exec.agent?.session
    const recorder = session === undefined ? undefined : recorders.get(session)
    if (recorder === undefined) return
    if (result.isError || mutations.get(exec) !== recorder || !isKnownRead(exec)) recorder.requireSnapshot()
    else recorder.verifyRead(exec.callId, exec.name)
  })
}
