/**
 * Basic replay-aware compaction backend.
 *
 * @module @deepseek-ai/dsh-compaction-basic
 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as schema } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import { isLocalOnlyEnabled } from '@deepseek-ai/dsh-http-proxy'
import { CompactionEngine, ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import type { CompactionResult, CompactionTrigger } from '@deepseek-ai/dsh-compaction'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import type { EpochHeader, Session, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { CONTEXT_WINDOW_EXCEEDED_CODE, HarnessError, IMAGE_OFFLOAD_REQUIRED_CODE, LlmError, errorChain } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig, RequestUserInput } from '@deepseek-ai/dsh-llm'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import { estimateContent, estimateToolsTokens, ROLE_OVERHEAD } from '@deepseek-ai/dsh-token-meter/estimate'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
// Type-only: makes the optional sibling service available to `ctx.get()`.
import type {} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { answeredRouteProjectionDefinition } from './answered-route.ts'
import type { AnsweredRoute } from './answered-route.ts'
import {
  routeKey,
  resolveCompactSpec,
  resolveConfig,
  resolveQuoteTokens,
  resolveTargetPolicy,
  TargetPressureConfigError,
} from './config.ts'
import {
  advanceCompactionLock,
  assertCompactionInactive,
  assertNoActiveCompaction,
  compactSurfaceRegion,
  selectCompactableRange,
} from './region.ts'
import { fittedOutputCap } from './output-cap.ts'
import { isSummaryInputFailure, isSummarySizeFailure, summarizeWithLlm, summaryReservationTokens } from './summarizer.ts'
import type { SummarizationInput, SummaryResult, SummaryRoute } from './summarizer.ts'
import type {
  BasicCompactionConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
} from './types.ts'

const automaticStateSchema = schema.object({
  turn: schema.number().int().nullable(),
  turnStart: schema.number().int(),
  active: schema.string().nullable(),
  overlap: schema.boolean(),
  lastFailure: schema.number().int(),
}).strict()
type AutomaticState = schema.infer<typeof automaticStateSchema>

/** An automatic failure can close only a new pair in the turn where the attempt began. */
const automaticState = {
  key: 'compactionAutomaticState',
  stateVersion: 1,
  stateSchema: automaticStateSchema,
  init: () => ({ turn: null, turnStart: -1, active: null, overlap: false, lastFailure: -1 }),
  apply: (state, event) => {
    switch (event.type) {
      case 'turn/start':
        return { ...state, turn: event.data.turn, turnStart: event.seq }
      case 'turn/end':
        return { ...state, turn: null }
      case 'session/end-seed':
      case 'compaction/start':
      case 'compaction/end':
        return {
          ...state,
          ...advanceCompactionLock(state, event),
          lastFailure: event.type === 'compaction/end' && event.data.error !== undefined ? event.seq : state.lastFailure,
        }
      default:
        // Other session events do not affect turn ownership or compaction markers.
        return state
    }
  },
} satisfies ProjectionDefinition<'compactionAutomaticState', AutomaticState>

function cancelled(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')
    || (error instanceof HarnessError && error.code === 'ABORTED')
}

export type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedTargetPolicy,
} from './types.ts'

/** Detach a route that names both provider and model; any other value is no route. */
function completeRoute(route: { provider?: string; model?: string } | undefined): SummaryRoute | undefined {
  if (route?.provider === undefined || route.provider.length === 0
    || route.model === undefined || route.model.length === 0) return undefined
  return { provider: route.provider, model: route.model }
}

/**
 * The header a step on a newly selected route will request under, or undefined
 * when the selection keeps the latest durable route. The previous reasoning
 * effort never carries over; a previous output cap carries over only when the
 * caller set it, so the destination adapter materializes its own defaults.
 */
function switchedHeader(previous: EpochHeader | undefined, selection: Readonly<ModelSelection>): EpochHeader | undefined {
  if (previous === undefined || completeRoute(previous.config) === undefined) return undefined
  if (previous.config.provider === selection.provider && previous.config.model === selection.model) return undefined
  const config: LlmCallConfig = { ...previous.config, ...selection }
  if (selection.reasoningEffort === undefined) delete config.reasoningEffort
  if (previous.adapterDefaults?.maxTokens === true) delete config.maxTokens
  const header: EpochHeader = { ...previous, config }
  delete header.adapterDefaults
  return header
}

/** Resolve the exact provider/model durably routed for the latest request. */
function routedTarget(session: Session): SummaryRoute | undefined {
  return completeRoute(session.requestHeader()?.config)
}

/**
 * Output tokens the routed request reserves, which the provider charges to the
 * same window as the prompt. The effective envelope's own cap wins; otherwise
 * the adapter's per-request default, which the adapter materializes when that
 * envelope omits one. No declared cap means no reservation.
 */
function reservedCompletionTokens(header: EpochHeader, defaultMaxTokens: number | undefined): number {
  return header.config.maxTokens ?? defaultMaxTokens ?? 0
}

/** A known endpoint always follows the active primary, even in online mode. */
function followsActiveRoute(ctx: Context, previous: string, selected?: string): boolean {
  return isLocalOnlyEnabled() || ctx.llm.listConfigurableProviders().some(entry =>
    entry.provider === previous || entry.provider === selected)
}

/** The pending selection can already differ from both the last answer and the request header. */
function conversationTarget(
  ctx: Context,
  agent: Agent,
  answered: AnsweredRoute,
  stepTarget?: SummaryRoute,
): SummaryRoute | undefined {
  const selected = stepTarget ?? completeRoute(agent.model.current()) ?? routedTarget(agent.session) ?? completeRoute(agent.options)
  const previous = completeRoute(answered ?? undefined)
  if (previous === undefined || followsActiveRoute(ctx, previous.provider, selected?.provider)) return selected
  return previous
}

/** Price snapshot for the first summary of an opted-in step-pressure transaction. */
interface AppendOnlyPressure {
  readonly spec: ResolvedCompactSpec
  readonly measurement: TokenMeasurement
  readonly contextOnlySeqs: readonly SessionSeq[]
  readonly replay: boolean
}

/** Only the opening marker may have been appended since the pressure measurement. */
function appendOnlyInput(
  input: SummarizationInput,
  session: Session,
  target: SummaryRoute,
  { spec, measurement, contextOnlySeqs }: AppendOnlyPressure,
): SummarizationInput {
  if (session.seq !== measurement.logRevision + 1
    || target.provider !== spec.target.provider || target.model !== spec.target.model
    || spec.summarizationProvider.length > 0 || input.contentRetry?.used === true) return input

  // The retained suffix must be entirely answered. Quoted dialogue is already part of the priced surface.
  const answered = selectCompactableRange(session, measurement, 0, true)
  if (answered === null || answered.end !== session.surface.nodes.at(-1)) return input
  const surface = session.deriveMessages()
  const retained = surface.length - input.messages.length
  if (retained <= 0 || retained !== contextOnlySeqs.length || surface.at(-1)?.role !== 'assistant'
    || input.messages.some((message, index) => message !== surface[index])) return input

  // A dropped developer update, suppressed reply, merged user run or split tool
  // image would make the last-N instruction point into the replacement range.
  const boundary = input.messages.length - 1
  for (let index = boundary; index < surface.length; index++) {
    const message = surface[index]
    const expected = (index - boundary) % 2 === 0 ? 'assistant' : 'user'
    if (message?.role !== expected
      || !message.content.some(block => block.type === 'text' && block.text.trim().length > 0)
      || !message.content.every(block => block.type === 'text' || (message.role === 'assistant' && block.type === 'reasoning'))) return input
  }

  // The suffix is exactly the messages after the shadowed range at compaction/start.
  // The directive joins this user turn, leaving every original message intact.
  const scope: RequestUserInput = {
    role: 'user',
    content: [{
      type: 'text',
      text: `The last ${retained} messages preceding this instruction will remain verbatim. `
        + 'Use them only as context. Summarize the earlier messages and exclude the retained messages.\n\n',
    }],
  }
  const surfaceTokens = estimateToolsTokens(session.requestHeader()) + measurement.surfaceTokens
  const inputTokens = Math.max(measurement.totalTokens, surfaceTokens) + estimateContent(scope.content) + ROLE_OVERHEAD
  const cap = fittedOutputCap(spec.maxTokens, spec.contextWindow, inputTokens + summaryReservationTokens())
  if (cap < spec.minSummaryTokens) return input
  return { ...input, messages: [...surface, scope], inputTokens, contextOnlySeqs }
}

/** Schemas of the policy fields shared by the default policy and exact model overrides. */
const policySchemas = {
  thresholdRatio: z.number(),
  headroomTokens: z.number().step(1).min(0),
  appendOnly: z.boolean(),
  retainTail: z.boolean(),
  retainRatio: z.number(),
  retainTokens: z.number().step(1).min(0),
  quoteRatio: z.number(),
  quoteTokens: z.number().step(1).min(0),
  quoteBeforeSummary: z.boolean(),
  includeFailedToolCalls: z.boolean(),
  summarizationProvider: z.string(),
  summarizationModel: z.string(),
  maxTokens: z.number().step(1).min(1),
  minSummaryTokens: z.number().step(1).min(1),
  maxSummaryOmissions: z.number().step(1).min(0),
  summaryToolResultLimits: z.object({
    thresholdChars: z.number().step(1).min(1),
    headChars: z.number().step(1).min(0),
    tailChars: z.number().step(1).min(0),
  }),
  maxPressureFailures: z.number().step(1).min(1),
  maxOverflowRetries: z.number().step(1).min(0),
}

const modelPolicy: z<ModelCompactPolicyConfig> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  ...policySchemas,
})

/**
 * Dependency-light compaction backend using `ctx.tokenMeter` for pressure,
 * recent-dialogue budgets, cited source events, and summary-convergence pricing.
 *
 * `summarize()` is the sole subclass customization hook; the replay and durable
 * mutation strategy stays fixed so every pricing decision uses the singleton
 * token meter.
 */
export class BasicCompactionEngine extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']

  static Config: z<BasicCompactionConfig> = z.object({
    ...policySchemas,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
  })

  /** Resolved and validated compaction configuration. */
  readonly config: ResolvedConfig

  private readonly warnedPressureConfigTargets = new Set<string>()
  private readonly overflowRetries = new WeakMap<Agent, number>()
  private readonly recoveryAgents = new WeakMap<Session, Agent>()
  /** Consecutive failed step-boundary compactions per agent, counted for one routed provider/model. */
  private readonly pressureFailures = new WeakMap<Agent, { target: string; count: number }>()
  /** Registered at construction; `summarize()` awaits it, so no read precedes readiness. */
  private readonly answeredRoute: Promise<ProjectionHandle<AnsweredRoute>>
  private readonly automatic?: Promise<ProjectionHandle<AutomaticState>>

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx)
    this.config = resolveConfig(config)
    this.answeredRoute = this.ctx.sessionProjections.register(answeredRouteProjectionDefinition)
    if (this.config.auto) {
      this.automatic = this.ctx.sessionProjections.register(automaticState)
      this._registerAutomaticCompaction()
    }
  }

  /** Fail plugin activation when a required projection cannot register. */
  protected async [Service.init](): Promise<void> {
    await Promise.all([this.answeredRoute, this.automatic])
  }

  private report(level: 'info' | 'warn', message: string): void {
    try {
      this.ctx.logger[level](message)
    } catch (loggingError: unknown) {
      // A diagnostic sink cannot decide step admission or overflow recovery.
      void loggingError
    }
  }

  /** Fill a missing lifecycle without competing with the region's single close attempt. */
  private async recordAutomaticFailure(
    session: Session,
    from: SessionLogOffset,
    trigger: 'step pressure' | 'context overflow recovery',
    error: unknown,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.automatic === undefined || error instanceof TargetPressureConfigError || cancelled(error, signal)) return
    try {
      const handle = await this.automatic
      const { turn, turnStart, active, lastFailure } = handle.stateOf(session)
      if (signal.aborted || turn === null || turnStart >= from || active !== null || lastFailure >= from) return
      const lifecycle = { compactionId: brandString<CompactionId>(randomUUID()), turn }
      const close = { ...lifecycle, error: `automatic compaction (${trigger}) failed: ${errorChain(error)}` }
      session.append([['compaction/start', lifecycle], ['compaction/end', close]])
    } catch (reportError: unknown) {
      this.report('warn', `could not record automatic compaction failure: ${errorChain(reportError)}`)
    }
  }

  /**
   * Register between-step pressure, model-switch pressure, and request-overflow
   * recovery. Pressure and overflow dispatch through `compactIfNeeded`; a model
   * switch prices the step's selected route at pre-step, before the claimed
   * input is committed to the step. All summaries use `summarize`.
   */
  private _registerAutomaticCompaction(): void {
    const { ctx } = this
    const logResult = (result: CompactionResult, trigger: string): void => {
      this.report('info',
        `compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes `
        + `(seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, `
        + `~${result.shadowedTokenCount} tokens)`,
      )
    }

    ctx.on('agent/pre-step', async (
      { agent, signal, modelSelection },
      next,
    ): Promise<PreStepDecision> => {
      if (signal.aborted) return next()
      const switched = switchedHeader(agent.session.requestHeader(), modelSelection)
      if (switched !== undefined) {
        // The step's route is fixed here, and the claimed input is still
        // recoverable: a failure returns it to the queue instead of losing it
        // behind `step/start`. Keep this selection through any summary retries.
        try {
          const result = await this.compactPressure(agent, switched, signal, true)
          if (result !== null) logResult(result, 'model switch')
        } catch (error: unknown) {
          signal.throwIfAborted()
          const message = error instanceof Error ? error.message : String(error)
          throw new LlmError(
            `Cannot switch to ${modelSelection.provider}/${modelSelection.model}: context compaction failed: ${message}. `
            + 'The previous request model is preserved; retry or select a model with a larger context window.',
            'MODEL_SWITCH_COMPACTION_FAILED',
            { cause: error },
          )
        }
        return next()
      }
      const from = agent.session.seq
      let result: CompactionResult | null
      try {
        result = await this.compactIfNeeded(agent, 'pressure', signal, modelSelection)
      } catch (error: unknown) {
        if (error instanceof LlmError && error.code === 'INVALID_REPLAY_STATE') throw error
        if (error instanceof TargetPressureConfigError) {
          if (this.warnedPressureConfigTargets.has(error.targetKey)) return next()
          this.warnedPressureConfigTargets.add(error.targetKey)
        } else {
          await this.recordAutomaticFailure(agent.session, from, 'step pressure', error, signal)
        }
        this.report('warn', `step compaction failed: ${errorChain(error)}; continuing the turn`)
        return next()
      }
      if (result !== null) logResult(result, 'step pressure')
      return next()
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetries.delete(agent)
    })
    // A successful response starts a fresh overflow-recovery sequence even
    // when tool calls continue the same turn into another request.
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'assistant/message' && event.type !== 'request/header') return
      const agent = this.recoveryAgents.get(session)
      if (agent === undefined) return
      if (event.type === 'assistant/message') {
        this.overflowRetries.delete(agent)
        return
      }
      const paused = this.pressureFailures.get(agent)
      if (paused !== undefined && paused.target !== routeKey(event.data.header.config)) this.pressureFailures.delete(agent)
    })

    ctx.on('agent/request-finish', async (
      { agent, reason, signal },
      next,
    ) => {
      // LlmRuntime lowers a request's output cap to the room its input leaves and reports that cap
      // on a reply cut there; the reply is sent again.
      const cut = reason.kind === 'max-tokens' && reason.maxTokens !== undefined
      const overflowed = (reason.kind === 'error' || reason.kind === 'aborted')
        && reason.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE
      const aborted = (): boolean => signal.aborted
      if ((!cut && !overflowed) || aborted()) return next()
      this.recoveryAgents.set(agent.session, agent)
      const retries = this.overflowRetries.get(agent) ?? 0
      const preflight = agent.session.seq
      let eligible: boolean
      try {
        const target = routedTarget(agent.session)
        eligible = target !== undefined && retries < resolveTargetPolicy(this.config, target).maxOverflowRetries
        if (eligible && cut) {
          const measurement = this.ctx.tokenMeter.measure(agent.session)
          eligible = selectCompactableRange(agent.session, measurement, 0, false) !== null
        }
      } catch (error: unknown) {
        await this.recordAutomaticFailure(agent.session, preflight, 'context overflow recovery', error, signal)
        if (!cancelled(error, signal)) {
          this.report('warn', `context-overflow preflight failed: ${errorChain(error)}; preserving the original finish`)
        }
        return next()
      }

      if (!eligible || aborted()) return next()

      // Resolves whether the compaction replaced the surface the retry is built from.
      const recover = async (): Promise<boolean> => {
        const generation = agent.session.surface.replaceGeneration
        const from = agent.session.seq
        let result: CompactionResult | null
        try {
          result = await this.compactIfNeeded(agent, 'context-overflow', signal)
        } catch (recoveryError: unknown) {
          await this.recordAutomaticFailure(agent.session, from, 'context overflow recovery', recoveryError, signal)
          const message = errorChain(recoveryError)
          // A model-free prune can land before later summary work fails. That
          // durable reduction is sufficient retry proof; do not discard it just
          // because the optional second phase threw. Cancellation still wins.
          if (!cancelled(recoveryError, signal) && agent.session.surface.replaceGeneration > generation) {
            this.report('warn',
              `context-overflow compaction failed after durable surface progress: ${message}; `
              + 'retrying from the replacement surface',
            )
            return true
          }
          const unrecovered = cut ? 'sending the request again unchanged' : 'preserving the original request error'
          this.report('warn',
            `context-overflow compaction failed: ${message}; ${cancelled(recoveryError, signal)
              ? 'cancellation prevents retry'
              : unrecovered}`,
          )
          return false
        }
        if (aborted() || agent.session.surface.replaceGeneration <= generation) return false
        if (result !== null) logResult(result, 'context overflow recovery')
        return true
      }

      if (cut) {
        // A reply cut at a lowered output cap is sent again once, whether or not the compaction succeeds.
        this.overflowRetries.set(agent, retries + 1)
        return { kind: 'retry', beforeResend: async () => { await recover() } }
      }
      if (!await recover()) return next()
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
  }

  /**
   * Summarize with the conversation's system prompt, tools and selected messages.
   * All routes and input revisions share one retry for a visible checkpoint.
   * An expanded request rejected for size or images can retry the region alone.
   * An implicit summary follows the active route and its policy. Online adapters without
   * configured endpoints can recover from overflow on the last answering model.
   * Override this sole hook for a template or remote summarizer.
   * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
   * @param agent - supplies the session history, fallback model, and session id.
   * @param signal - optional cancellation forwarded to the adapter.
   * @param pressure - original measurement on the first eligible step-pressure request.
   * @param stepTarget - fixed destination of an in-progress model switch.
   * @returns safe text summary blocks and the exact auxiliary call envelope and output.
   */
  protected async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
    pressure?: AppendOnlyPressure,
    stepTarget?: SummaryRoute,
  ): Promise<SummaryResult> {
    const target = conversationTarget(this.ctx, agent, (await this.answeredRoute).stateOf(agent.session), stepTarget)
    const config = target === undefined
      ? this.config
      : resolveTargetPolicy(this.config, target)
    try {
      if (pressure !== undefined && target !== undefined) {
        const expanded = appendOnlyInput(input, agent.session, target, pressure)
        if (pressure.replay && expanded === input) {
          throw new LlmError('Recorded compaction context no longer matches the eligible messages', 'INVALID_REPLAY_STATE')
        }
        if (expanded !== input) {
          try {
            return await summarizeWithLlm(this.ctx, config, expanded, agent, target, signal)
          } catch (error: unknown) {
            signal?.throwIfAborted()
            // A concurrent edit must pass the region's stability check before any more calls.
            if (pressure.replay || agent.session.seq !== pressure.measurement.logRevision + 1) throw error
            // Retry the selected region before asking it to omit, shorten or offload any input.
            const offload = error instanceof LlmError && error.code === IMAGE_OFFLOAD_REQUIRED_CODE
            if (!isSummarySizeFailure(error) && !offload) throw error
          }
        }
      }
      return await summarizeWithLlm(this.ctx, config, input, agent, target, signal)
    } catch (error: unknown) {
      if (isLocalOnlyEnabled() || pressure?.replay || cancelled(error, signal) || target === undefined
        || config.summarizationProvider.length > 0 || isSummaryInputFailure(error)) throw error
      const selected = completeRoute(agent.model.current())
      if (selected === undefined
        || (selected.provider === target.provider && selected.model === target.model)) throw error
      this.report('warn',
        `compaction summary on ${target.provider}/${target.model} failed: ${errorChain(error)}; `
        + `retrying on the selected model ${selected.provider}/${selected.model}`,
      )
      return summarizeWithLlm(this.ctx, resolveTargetPolicy(this.config, selected), input, agent, selected, signal)
    }
  }

  /**
   * Compact for replayed step-boundary pressure or one provider-confirmed context
   * overflow. A pending pressure switch is priced on its destination. Otherwise
   * both triggers price the latest durable routed request envelope and
   * overflow bypasses the normal threshold so it can force one useful balanced
   * reduction. Either way the answered history becomes one checkpoint. Pressure
   * leaves tool results no assistant message has followed after the checkpoint;
   * overflow recovery replaces them too.
   * @param agent - agent whose latest durable routed request is measured.
   * @param trigger - normal step-boundary pressure or context-overflow recovery.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @param stepSelection - fixed pre-step destination, if called from the step listener.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
    stepSelection?: Readonly<ModelSelection>,
  ): Promise<CompactionResult | null> {
    const header = agent.session.requestHeader()
    if (header === undefined || routedTarget(agent.session) === undefined) return null
    switch (trigger) {
      case 'pressure': {
        // A direct pressure check can run before pre-step sees a pending selection.
        // Never query the old provider for capacity during that interval.
        const selection = stepSelection ?? agent.model.current()
        if (selection !== undefined && followsActiveRoute(this.ctx, header.config.provider, selection.provider)) {
          const switched = switchedHeader(header, selection)
          if (switched !== undefined) return this.compactPressure(agent, switched, signal, true)
        }
        return this.compactStepPressure(agent, header, signal)
      }
      case 'context-overflow': {
        signal.throwIfAborted()
        this.ctx.get('toolResultPruner')?.pruneSession(agent.session, 'context-overflow')
        const measurement = this.ctx.tokenMeter.measure(agent.session)
        const range = selectCompactableRange(agent.session, measurement, 0, false)
        if (range === null) return null
        signal.throwIfAborted()
        return this.compactRegion(range.start, range.end, agent, signal)
      }
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(trigger, 'compaction trigger')
    }
  }

  /**
   * Step-boundary pressure on the routed model. After `maxPressureFailures`
   * consecutive failures, or one failure because the summary request does not
   * fit the context window, the check pauses for this route. A committed
   * manual or overflow compaction or a committed route change releases the pause.
   * Switch probes leave it alone. A failed attempt counts even when its own compaction committed.
   */
  private async compactStepPressure(
    agent: Agent,
    header: EpochHeader,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    const target = routeKey(header.config)
    const recorded = this.pressureFailures.get(agent)
    const failures = recorded?.target === target ? recorded.count : 0
    const maxFailures = resolveTargetPolicy(this.config, header.config).maxPressureFailures
    if (failures >= maxFailures) return null
    try {
      return await this.compactPressure(agent, header, signal, false)
    } catch (error: unknown) {
      if (error instanceof LlmError && error.code === 'INVALID_REPLAY_STATE') throw error
      if (!(error instanceof TargetPressureConfigError) && !cancelled(error, signal)) {
        const tooLarge = isSummarySizeFailure(error)
        const count = tooLarge ? maxFailures : failures + 1
        this.recoveryAgents.set(agent.session, agent)
        this.pressureFailures.set(agent, { target, count })
        if (count >= maxFailures) {
          this.report('warn',
            `step compaction is paused ${tooLarge
              ? 'because the summary request does not fit the context window'
              : `after ${count} consecutive failures`} `
            + 'until a compaction succeeds or the model changes',
          )
        }
      }
      throw error
    }
  }

  /**
   * Price the proposed header; switch checks require history below its
   * threshold.
   */
  private async compactPressure(
    agent: Agent,
    header: EpochHeader,
    signal: AbortSignal,
    requireBelowThreshold: boolean,
  ): Promise<CompactionResult | null> {
    const target = header.config
    const policy = resolveTargetPolicy(this.config, target)
    const meter = this.ctx.tokenMeter
    let measurement = meter.measure(agent.session, header)
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    const automatic = await this.automatic
    signal.throwIfAborted()
    if (automatic === undefined) assertNoActiveCompaction(agent.session, 'automatic pressure compaction')
    else assertCompactionInactive(automatic.stateOf(agent.session).active, 'automatic pressure compaction')
    if (info.context === undefined) {
      throw new TargetPressureConfigError(
        routeKey(target),
        `compaction-basic: no context capacity for ${target.provider}/${target.model}; `
        + 'configure contextWindow on that adapter model',
      )
    }
    const spec = resolveCompactSpec(
      policy,
      info.context.contextWindow,
      reservedCompletionTokens(header, info.defaultMaxTokens),
    )
    if (measurement.totalTokens < spec.thresholdTokens) return null

    const range = selectCompactableRange(agent.session, measurement, spec.retainTokens, true)
    if (range === null) {
      if (!requireBelowThreshold) return null
      throw new Error(
        'no safe compaction range can reduce context below threshold '
        + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
      )
    }
    let pressure: AppendOnlyPressure | undefined
    if (!requireBelowThreshold) {
      const recorded = this.ctx.waterfall('compaction/summary-context', agent.session.id, () => undefined)
      const eligible = spec.retainTokens > 0 && (spec.appendOnly || info.promptCache === 'append-only')
      if (recorded === undefined ? eligible : recorded.length > 0) {
        const nodes = agent.session.surface.nodes
        const contextOnlySeqs = nodes.slice(nodes.indexOf(range.end) + 1)
        if (recorded !== undefined && (recorded.length !== contextOnlySeqs.length
          || recorded.some((seq, index) => seq !== contextOnlySeqs[index]))) {
          throw new LlmError('Recorded compaction context differs from the retained suffix', 'INVALID_REPLAY_STATE')
        }
        pressure = { spec, measurement, contextOnlySeqs, replay: recorded !== undefined }
      }
    }
    const result = await compactSurfaceRegion(
      this.regionDependencies(pressure, target),
      agent.session,
      range.start,
      range.end,
      agent,
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        quoteTokens: spec.quoteTokens,
        quoteBeforeSummary: spec.quoteBeforeSummary,
        includeFailedToolCalls: spec.includeFailedToolCalls,
        checkpointLimitTokens: spec.thresholdTokens - (measurement.totalTokens - range.tokens),
        maxSummaryOmissions: spec.maxSummaryOmissions,
        toolResultLimits: spec.summaryToolResultLimits,
      },
      signal,
    )
    if (!requireBelowThreshold) this.pressureFailures.delete(agent)
    measurement = meter.measure(agent.session, header)
    if (measurement.totalTokens < spec.thresholdTokens) return result

    throw /* plain-error: Both callers report any failure by its message; the model-switch caller supplies the code. */ new Error(
      'compaction still above threshold '
      + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
    )
  }

  /**
   * Compact one inclusive positional range from the agent-owned surface using
   * the effective token meter for all retention and shrink pricing.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session, used by the summarizer.
   * @param signal - optional summarization cancellation signal.
   * @returns the successful durable compaction result.
   */
  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    return this.compactRange(
      start,
      end,
      agent,
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        ...this.routedBudgets(agent.session),
      },
      signal,
    )
  }

  /** Run one region transaction; a committed checkpoint ends a pause of step-boundary summaries. */
  private async compactRange(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    options: Parameters<typeof compactSurfaceRegion>[5],
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const result = await compactSurfaceRegion(
      this.regionDependencies(), agent.session, start, end, agent, options, signal,
    )
    this.pressureFailures.delete(agent)
    return result
  }

  /**
   * Force one useful idle-session compaction below the pressure threshold, and
   * resolve only after its standalone marker pair is durably checkpointed. Tool
   * results no assistant message has followed stay after the checkpoint.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - cancellation scoped to this compaction request.
   * @param sourceCommandId - initiating command identity for presentation correlation.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  override compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const range = selectCompactableRange(
            agent.session,
            this.ctx.tokenMeter.measure(agent.session),
            0,
            true,
          )
          if (range === null) {
            assertNoActiveCompaction(agent.session, 'manual compaction')
            return null
          }
          return await this.compactRange(
            range.start,
            range.end,
            agent,
            {
              owner: null,
              stability: 'selected-span',
              ...this.routedBudgets(agent.session),
              ...sourceCommandId === undefined ? {} : { sourceCommandId },
              flush: async () => {
                await this.ctx.sessions.flush(agent.session)
              },
            },
            operationSignal,
          )
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError(
              'cancelled',
              'manual compaction was cancelled',
              { cause: error },
            )
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /** Recent-dialogue settings and summary retry limits under the latest routed request's policy and context window. */
  private routedBudgets(session: Session): Pick<
    Parameters<typeof compactSurfaceRegion>[5],
    'quoteTokens' | 'quoteBeforeSummary' | 'includeFailedToolCalls' | 'maxSummaryOmissions' | 'toolResultLimits'
  > {
    const target = routedTarget(session)
    const policy = target === undefined ? this.config : resolveTargetPolicy(this.config, target)
    return {
      quoteTokens: resolveQuoteTokens(policy, session.requestContext()?.contextWindow),
      quoteBeforeSummary: policy.quoteBeforeSummary,
      includeFailedToolCalls: policy.includeFailedToolCalls,
      maxSummaryOmissions: policy.maxSummaryOmissions,
      toolResultLimits: policy.summaryToolResultLimits,
    }
  }

  /** Bind the effective token meter and dynamically dispatched summarizer hook. */
  private regionDependencies(pressure?: AppendOnlyPressure, stepTarget?: SummaryRoute): Parameters<typeof compactSurfaceRegion>[0] {
    return {
      meter: this.ctx.tokenMeter,
      fileText: ref => this.ctx.llm.fileRequestText(ref),
      summarize: (input, owner, abort) => {
        // A rebuilt input belongs to region recovery, even when it has the same message count.
        const first = pressure
        pressure = undefined
        return this.summarize(input, owner, abort, first, stepTarget)
      },
      recover: (error, agent, sourceEventSeqs, signal) => this.ctx.waterfall('compaction/summary-error', {
        session: agent.session,
        sourceEventSeqs,
        error,
        ...signal === undefined ? {} : { signal },
      }, () => false),
      shorten: (content, limits) => this.ctx.get('toolResultPruner')?.pruneContent(content, limits) ?? null,
    }
  }
}

export default BasicCompactionEngine
