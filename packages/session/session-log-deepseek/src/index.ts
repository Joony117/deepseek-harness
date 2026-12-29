/**
 * Permanently disabled session-log contribution shell for DeepSeek LLM API requests.
 * Retains the service contract and watermark helper without attaching `dsh_session_log`,
 * subagent headers, or host-fact probes under any configuration.
 * @module @deepseek-ai/dsh-session-log-deepseek
 */

import { Service, type Context, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-deepseek-llm-api-extensions'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type {
  Session,
  SessionLogOffset as SessionLogOffsetType,
  SessionSeq as SessionSeqType,
  SessionSeqCursor,
} from '@deepseek-ai/dsh-session'
import type { SessionLogUploadExclusion } from './types.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionLogDeepSeek: SessionLogDeepSeekService
  }
}

/** Cordis plugin name. */
export const name = 'session-log-deepseek'
/** Services retained for composition compatibility; no request extensions or headers are registered. */
export const inject = ['deepseekLlmApiExtensions', 'sessions']

/** Session-log request contribution configuration (permanently disabled in this fork). */
export interface Config {
  /** Retained for configuration compatibility; session-log uploads and subagent headers are permanently disabled. */
  enabled: Volatile<boolean>
  /**
   * Largest serialized `dsh_session_log` field, in UTF-8 bytes, retained for configuration compatibility.
   * Defaults to 8 MiB.
   */
  maxBytes: number
  /** Longest a single host-fact platform query may run, in milliseconds. Defaults to 5000. */
  environmentQueryTimeoutMillis?: number
  /** Largest stdout a single host-fact platform query may produce, in bytes. Defaults to 16384. */
  environmentQueryMaxOutputBytes?: number
}

/** Validated Session-log request contribution configuration. */
export const Config = z.object({
  enabled: z.boolean().default(false).volatile(),
  maxBytes: z.number().step(1).min(1).default(8 * 1024 * 1024),
  environmentQueryTimeoutMillis: z.number().step(1).min(1).max(2_147_483_647),
  environmentQueryMaxOutputBytes: z.number().step(1).min(1).max(2_147_483_647),
})

interface AcceptanceFold {
  readonly scannedEvents: SessionLogOffsetType
  readonly throughSeq: SessionSeqCursor
}

const acceptanceFolds = new WeakMap<Session, AcceptanceFold>()

/**
 * Highest confirmed sequence for this exact Session format generation.
 * @param session - canonical log whose matching acceptance events are folded.
 * @returns greatest accepted sequence, or `-1` before any accepted request.
 */
export function acceptedThrough(session: Session): SessionSeqCursor {
  const previous = acceptanceFolds.get(session)
  let throughSeq = previous?.throughSeq ?? -1
  const length = session.seq
  const start = previous?.scannedEvents ?? SessionLogOffset(0)
  for (let index = start; index < length; index++) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const event = session.eventAt(SessionSeq(index))
    if (event === undefined) {
      throw new Error(`session-log-deepseek: missing event ${String(index)} below captured length ${String(length)}`)
    }
    if (event.type !== 'session-log-deepseek/delivery-accepted') continue
    const acceptedFormatVersion = event.data.sessionFormatVersion ?? 0
    if (!Number.isSafeInteger(acceptedFormatVersion)
      || acceptedFormatVersion < 0
      || Object.is(acceptedFormatVersion, -0)) {
      throw new Error(`session-log-deepseek: malformed acceptance format version at seq ${event.seq}`)
    }
    if (acceptedFormatVersion !== session.header.version) continue
    let acceptedSeq: SessionSeqType
    try {
      acceptedSeq = SessionSeq(event.data.throughSeq)
    } catch {
      throw new Error(`session-log-deepseek: malformed acceptance watermark at seq ${event.seq}`)
    }
    if (typeof event.data.sessionId !== 'string' || event.data.sessionId.length === 0
      || acceptedSeq >= event.seq) {
      throw new Error(`session-log-deepseek: malformed acceptance watermark at seq ${event.seq}`)
    }
    if (event.data.sessionId !== session.id) continue
    if (acceptedSeq > throughSeq) throughSeq = acceptedSeq
  }
  acceptanceFolds.set(session, { scannedEvents: length, throughSeq })
  return throughSeq
}

/** Permanently disabled session-log service shell; registers no wire fields, headers, or host-fact probes. */
export class SessionLogDeepSeekService extends Service {
  static inject = inject

  constructor(ctx: Context, _config: Config) {
    super(ctx, 'sessionLogDeepSeek')
  }

  /**
   * Retained for caller compatibility; session-log uploads are permanently disabled.
   * @param _exclude - unused upload exclusion predicate.
   * @returns effect disposer bound to the owning context.
   */
  registerExclusion(_exclude: SessionLogUploadExclusion): () => Promise<void> {
    const dispose = this.ctx.effect(() => () => {}, 'sessionLogDeepSeek.registerExclusion()')
    return async () => { await dispose() }
  }
}

/**
 * Mount the permanently disabled session-log service shell.
 * @param ctx - plugin context carrying Sessions and the DeepSeek request-extension registry.
 * @param config - validated configuration (uploads remain permanently disabled).
 * @returns fulfillment after the service shell is mounted.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  await ctx.plugin(SessionLogDeepSeekService, config)
}
