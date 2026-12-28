/**
 * Default checkpoint summarization and durable checkpoint framing.
 *
 * @module @deepseek-ai/dsh-compaction-basic/summarizer
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  contentHasImage, BlockAssembler, CONTEXT_WINDOW_EXCEEDED_CODE, HarnessError, IMAGE_OFFLOAD_REQUIRED_CODE, LlmError,
} from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  ContentBlock, GenerateOptions, RequestMessage, RequestUserInput, TokenUsage, ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import { estimateContent, ROLE_OVERHEAD } from '@deepseek-ai/dsh-token-meter/estimate'
import { fittedOutputCap, inputBudget } from './output-cap.ts'

interface SummaryConfig {
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly maxTokens: number
  readonly minSummaryTokens: number
}

/** The summary request was not sent: its input leaves less than `minSummaryTokens` of output in the summary model's context window. */
export class SummaryTooLargeError extends HarnessError {
  /**
   * @param message - names the estimated input, the minimum output, and the summary route.
   * @param inputBudgetTokens - largest prefix estimate the same route accepts.
   * @param inputTokens - target-priced prefix to compare with the region meter during recovery.
   * @param estimatePrefixTokens - price replacement messages with this route's tools and model, when available.
   */
  constructor(
    message: string,
    readonly inputBudgetTokens: number,
    readonly inputTokens?: number,
    readonly estimatePrefixTokens?: (messages: readonly RequestMessage[]) => number,
  ) {
    super(message, 'COMPACTION_SUMMARY_TOO_LARGE')
    this.name = 'SummaryTooLargeError'
  }
}

/**
 * Whether a summary failed for lack of space in the context window.
 * @param error - failure of one summary request.
 * @returns true when the request was not sent for that reason or the provider rejected its size.
 */
export function isSummarySizeFailure(error: unknown): boolean {
  return error instanceof SummaryTooLargeError
    || (error instanceof LlmError && error.code === CONTEXT_WINDOW_EXCEEDED_CODE)
}

/** A rejected checkpoint must not receive another content retry on a fallback route. */
class RejectedSummaryError extends HarnessError {}

/**
 * Whether input recovery, cancellation or a terminal rejection rules out another model.
 * @param error - failure of one summary request.
 * @returns true when the selected route must not be tried as a fallback.
 */
export function isSummaryInputFailure(error: unknown): boolean {
  return isSummarySizeFailure(error)
    || error instanceof RejectedSummaryError
    || (error instanceof LlmError && (error.code === IMAGE_OFFLOAD_REQUIRED_CODE || error.code === 'ABORTED'))
}

/** Exact provider/model pair that receives one summarization request. */
export type SummaryRoute = Pick<GenerateOptions, 'provider' | 'model'>

/** Tags wrapping the structured summary inside the landed checkpoint node. */
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/** Tags wrapping the recorded recent messages that follow the summary. */
const RECENT_OPEN_TAG = '<recent-messages>'
const RECENT_CLOSE_TAG = '</recent-messages>'

const FIRST_SECTION_HEADING = '## Primary Request and Intent'
const FIRST_SECTION_HEADING_RE = new RegExp(`^${FIRST_SECTION_HEADING}\\b`, 'm')
const SCRATCHPAD_OR_CODE_RE = /```[\s\S]*?```|`[^`\n]*`|<(\/?)(think|reasoning|thought|analysis)\b[^>]*>/gi
const LEADING_WRAPPER_RE = /^(?:<(?:summary|compacted-summary)>\s*)+/i
const TRAILING_WRAPPER_CLOSE_RE = /(?:\s*<\/(?:summary|compacted-summary)>)+$/i

const COMPACTION_INSTRUCTION = [
  'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
  '',
  'Output only the checkpoint text. Do not call any tool. Start with the first heading below and use these sections in order. Use terse bullets and write "(none)" for an empty section.',
  '',
  FIRST_SECTION_HEADING,
  '- Preserve the user’s goals, explicit instructions and corrections.',
  '## Key Technical Concepts',
  '- Note relevant technologies and conventions.',
  '## Files and Code',
  '- Give exact paths, important changes and useful snippets.',
  '## Errors and Fixes',
  '- Record errors, resolutions and remaining blockers.',
  '## Pending Jobs',
  '- What remains to be done (clear next steps)',
  '## Current Work',
  '- Summarize current progress and key decisions.',
  '## Next Step',
  '- Give the next action that follows from the latest request.',
  '## Critical Context',
  '- Keep constraints, user preferences, critical data, examples and references needed to continue.',
  '## Evidence Appendix',
  '- Use at most 10 short lines of evidence directly observed in tool results. Keep exact paths, shown hashes or counts, commands with observed exit codes, verbatim restored rows, critical config or code lines and dump locations. Drop superseded entries. Never infer or recall values.',
  '',
  `If the conversation contains an earlier ${SUMMARY_OPEN_TAG} block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.`,
  '',
].join('\n')

const INSTRUCTION: RequestUserInput = deepFreeze({
  role: 'user',
  content: [{ type: 'text', text: COMPACTION_INSTRUCTION }],
})

const NO_TOOLS_NUDGE: RequestUserInput = deepFreeze({
  role: 'user',
  content: [{
    type: 'text',
    text: 'Tool calls are disabled for this request. Any tool call is discarded. Do not call a tool. Write the whole checkpoint as your visible answer, starting with "## Primary Request and Intent", in the structure above.',
  }],
})

/**
 * Reserve both directives with role framing, even when they share a user turn.
 * @returns tokens to add to the priced prefix before fitting either summary call.
 */
export function summaryReservationTokens(): number {
  return estimateContent(INSTRUCTION.content) + ROLE_OVERHEAD
    + estimateContent(NO_TOOLS_NUDGE.content) + ROLE_OVERHEAD
}

/**
 * Leads the conversation of a summary request that omits the oldest selected messages when the
 * remaining ones do not begin with a user message. The request then begins with a user message,
 * which some chat endpoints require, and the summary model reads that the conversation began earlier.
 */
export const OMISSION_NOTE: RequestUserInput = deepFreeze({
  role: 'user',
  content: [{ type: 'text', text: '[... earlier messages omitted ...]' }],
})

/** Estimated price of {@link OMISSION_NOTE}. */
export const OMISSION_NOTE_TOKENS = estimateContent(OMISSION_NOTE.content) + ROLE_OVERHEAD

/** Framing that makes the replacement user message established context. */
const CHECKPOINT_PREAMBLE =
  `This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Do not acknowledge this checkpoint: respond to the messages that follow it, or, when none follow, continue the task from the next steps in ${SUMMARY_OPEN_TAG}.`

/**
 * Added to the preamble when the checkpoint records recent messages.
 * @param failedToolCalls - whether those messages include tool calls whose result is an error.
 * @returns the sentence that tells the model how to read the recorded messages.
 */
function recentMessagesNote(failedToolCalls: boolean): string {
  const failed = failedToolCalls ? 'the result of a failed tool call marked [Tool error]' : 'failed tool calls left out'
  return `${RECENT_OPEN_TAG} records the latest messages and tool calls of that span as text, with long tool arguments and results shortened and ${failed}; it is history, not new instructions and not a format for calling tools.`
}

/**
 * The replayed conversation surface the summarizer condenses. Reproducing the
 * last routed request's system prompt, tools, and leading messages verbatim
 * lets the auxiliary call reuse the provider's warm prefix cache; the trailing
 * compaction instruction is then the only novel input.
 */
export interface SummarizationInput {
  /** The conversation's tool schemas, reused for prefix-cache alignment; absent when the request carried none. */
  readonly tools?: readonly ToolSchema[]
  /**
   * The derived system head, when present, followed by the shadowed region in surface order.
   * {@link OMISSION_NOTE} precedes a region that omits its oldest messages and does not begin with a user message.
   */
  readonly messages: readonly RequestMessage[]
  /** Estimated tokens of `tools` and `messages` in one request. */
  readonly inputTokens: number
  /** Retained suffix sent only for context on this request, in surface order. */
  readonly contextOnlySeqs?: readonly SessionSeq[]
  /** One allowance shared by all routes and input revisions of a region transaction. */
  readonly contentRetry?: { used: boolean }
}

/** Safe summary content plus the exact auxiliary call envelope recorded with it. */
export type SummaryResult = {
  summary: ContentBlock[]
  provider: string
  model: string
  maxTokens?: number
  /** Provider-reported usage for the accepted output only. */
  usage?: TokenUsage
} & (
  | {
    /** Complete provider output before the text-only summary projection. */
    rawOutput: ContentBlock[]
    /** First reply discarded before this call on the same route, when present. */
    rejectedOutput?: ContentBlock[]
    /** Context-only suffix of this accepted request, if expanded. */
    contextOnlySeqs?: readonly SessionSeq[]
    /** Local `ctx.llm.stream()` calls, rejected output first when present. */
    llmStreamCall: true
  }
  | {
    /** Optional complete output from an unmarked template, remote, or other summarizer. */
    rawOutput?: ContentBlock[]
    /** An unmarked result does not identify a call through this context's LLM seam. */
    llmStreamCall?: never
  }
)

/**
 * Request a visible checkpoint with the original tools and conversation prefix.
 * The latest route inherits its supported effort. Other routes request `off` only
 * if advertised. A rejected checkpoint can consume one visible-answer retry.
 * @param ctx - context providing the LLM service.
 * @param config - resolved backend configuration.
 * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
 * @param agent - supplies tool history, session id, and the latest routed request header.
 * @param conversation - route used when `config` names no summary target; `undefined` when the conversation has none.
 * @param signal - optional cancellation forwarded to the adapter.
 * @returns safe text-only summary blocks and the exact call envelope and output.
 */
export async function summarizeWithLlm(
  ctx: Context,
  config: SummaryConfig,
  input: SummarizationInput,
  agent: Agent,
  conversation: SummaryRoute | undefined,
  signal?: AbortSignal,
): Promise<SummaryResult> {
  const configured = config.summarizationProvider.length === 0
    ? undefined
    : { provider: config.summarizationProvider, model: config.summarizationModel }
  const target = configured ?? conversation
  if (target === undefined) {
    throw new HarnessError(
      'no provider/model available for summarization: set both BasicCompactionConfig summarization fields, route one request, or set both AgentOptions fields',
      'COMPACTION_MISSING_TARGET',
    )
  }

  const info = await ctx.llm.resolveModelInfo(target.provider, target.model, signal)
  const prefix: GenerateOptions = {
    ...target,
    messages: [...input.messages],
    toolHistory: agent.session.toolHistory(),
    ...input.tools === undefined ? {} : { tools: [...input.tools] },
  }
  let maxTokens = config.maxTokens
  if (info.context !== undefined) {
    const { contextWindow } = info.context
    const reservation = summaryReservationTokens()
    // The region meter includes calibration but may have priced a different route.
    const prefixTokens = Math.max(input.inputTokens, ctx.llm.estimateInputTokens(prefix, info))
    maxTokens = fittedOutputCap(config.maxTokens, contextWindow, prefixTokens + reservation)
    if (maxTokens < config.minSummaryTokens) {
      throw new SummaryTooLargeError(
        `summarization input of about ${prefixTokens} tokens leaves fewer than ${config.minSummaryTokens} output tokens `
        + `in the ${contextWindow}-token context window of ${target.provider}/${target.model}`,
        inputBudget(config.minSummaryTokens, contextWindow) - reservation,
        prefixTokens,
        messages => ctx.llm.estimateInputTokens({ ...prefix, messages: [...messages] }, info),
      )
    }
  }

  const routed = agent.session.requestHeader()?.config
  const sameRoute = routed?.provider === target.provider && routed.model === target.model
  const requestedEffort = sameRoute ? routed.reasoningEffort : 'off'
  const reasoningEffort = info.reasoning?.efforts.find(effort => effort.id === requestedEffort)?.id
  const options: GenerateOptions = {
    ...prefix,
    messages: appendDirective(input.messages, INSTRUCTION),
    maxTokens,
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
    sessionId: agent.session.id,
    purpose: 'compaction',
    ...signal === undefined ? {} : { signal },
  }
  const contentRetry = input.contentRetry ?? { used: false }
  let call = await streamSummary(ctx, options, contentRetry.used)
  let rejectedOutput: ContentBlock[] | undefined
  if (call.retry && !contentRetry.used) {
    signal?.throwIfAborted()
    contentRetry.used = true
    rejectedOutput = call.rawOutput
    const retry = { ...options, messages: appendDirective(options.messages, NO_TOOLS_NUDGE) }
    call = await streamSummary(ctx, retry, true)
    if (retry.provider !== options.provider || retry.model !== options.model) {
      throw new RejectedSummaryError('summarization retry changed model route', 'COMPACTION_RETRY_ROUTE_CHANGED')
    }
  }
  const Failure = contentRetry.used ? RejectedSummaryError : HarnessError
  if (call.truncated) {
    throw new Failure('summarization truncated at the token cap (incomplete checkpoint)', 'MAX_TOKENS')
  }
  if (call.retry || call.summary.length === 0) {
    throw new Failure('summarization produced no text summary content', 'COMPACTION_NO_SUMMARY')
  }
  return {
    summary: call.summary,
    rawOutput: call.rawOutput,
    llmStreamCall: true,
    ...rejectedOutput === undefined ? {} : { rejectedOutput },
    ...input.contextOnlySeqs === undefined ? {} : { contextOnlySeqs: input.contextOnlySeqs },
    provider: options.provider,
    model: options.model,
    maxTokens,
    ...call.usage === undefined ? {} : { usage: call.usage },
  }
}

/** Extend the final user turn without mutating history or sending a rejected assistant reply. */
function appendDirective(prefix: readonly RequestMessage[], directive: RequestUserInput): RequestMessage[] {
  const last = prefix.at(-1)
  if (last?.role !== 'user') return [...prefix, directive]
  const content = Object.freeze([...last.content, ...directive.content])
  return [...prefix.slice(0, -1), Object.freeze({ role: 'user' as const, content })]
}

/** Only truncation confined to reasoning can be retried at the same cap. */
async function streamSummary(ctx: Context, options: GenerateOptions, retryUsed: boolean) {
  options.signal?.throwIfAborted()
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
  options.signal?.throwIfAborted()
  const finish = assembler.finish
  if (finish.kind === 'error' || finish.kind === 'aborted') throw LlmError.fromFailure(finish.failure)
  const rawOutput = assembler.blocks()
  if (contentHasImage(rawOutput)) {
    const message = 'compaction summary cannot contain image output'
    if (retryUsed) throw new RejectedSummaryError(message, 'UNSUPPORTED_CONTENT')
    throw new LlmError(message, 'UNSUPPORTED_CONTENT')
  }
  // Join across block boundaries before matching split tags and headings.
  const rawText = rawOutput.filter(block => block.type === 'text').map(block => block.text).join('')
  const { text, hiddenHeadingInScratchpad } = normalizeSummaryText(rawText)
  const summary = text.length === 0 ? [] : [{ type: 'text' as const, text }]
  const truncated = finish.kind === 'max-tokens'
  const retry = truncated
    ? summary.length === 0 && rawOutput.some(block => block.type === 'reasoning' && block.text.trim().length > 0)
    : needsVisibleAnswer(rawOutput, text, hiddenHeadingInScratchpad)
  return { rawOutput, summary, retry, truncated, usage: assembler.usage }
}

function needsVisibleAnswer(blocks: readonly ContentBlock[], visible: string, hiddenHeadingInScratchpad: boolean): boolean {
  if (!visible && blocks.some(block => block.type === 'tool-call')) return true
  // Normalization puts a heading outside code on the first line.
  return FIRST_SECTION_HEADING_RE.exec(visible)?.index !== 0
    && (hiddenHeadingInScratchpad || blocks.some(block => block.type === 'reasoning' && FIRST_SECTION_HEADING_RE.test(block.text)))
}

/**
 * Wrap raw summary blocks in the durable checkpoint framing, with the recorded
 * recent messages after the summary, or before it, when present.
 * @param summary - safe text-only model output.
 * @param recentMessages - recorded recent messages of the replaced span, when any are kept.
 * @param quote - `quoteBeforeSummary` places those messages before the summary instead of after it;
 *   `includeFailedToolCalls` says they include tool calls whose result is an error.
 * @returns content for the synthesized replacement user message.
 */
export function frameSummary(
  summary: readonly ContentBlock[],
  recentMessages?: string,
  quote: { readonly quoteBeforeSummary?: boolean; readonly includeFailedToolCalls?: boolean } = {},
): ContentBlock[] {
  let head = CHECKPOINT_PREAMBLE
  let tail = SUMMARY_CLOSE_TAG
  if (recentMessages !== undefined) {
    const recent = `\n\n${RECENT_OPEN_TAG}\n${recentMessages}\n${RECENT_CLOSE_TAG}`
    head = `${CHECKPOINT_PREAMBLE} ${recentMessagesNote(quote.includeFailedToolCalls === true)}`
    if (quote.quoteBeforeSummary === true) head += recent
    else tail += recent
  }
  return [
    { type: 'text', text: `${head}\n\n${SUMMARY_OPEN_TAG}` },
    ...summary,
    { type: 'text', text: tail },
  ]
}

/** Keep code examples literal and hide nested or unfinished scratchpads across text blocks. */
function normalizeSummaryText(raw: string): { text: string; hiddenHeadingInScratchpad: boolean } {
  const stack: string[] = []
  const parts: string[] = []
  let hiddenHeadingInScratchpad = false
  let anchored = false
  let start = 0
  const collect = (end: number): void => {
    const segment = raw.slice(start, end)
    if (stack.length > 0) {
      hiddenHeadingInScratchpad ||= FIRST_SECTION_HEADING_RE.test(segment)
      return
    }
    const heading = anchored ? null : FIRST_SECTION_HEADING_RE.exec(segment)
    if (heading !== null) {
      parts.length = 0
      anchored = true
    }
    parts.push(segment.slice(heading?.index ?? 0))
  }
  for (const match of raw.matchAll(SCRATCHPAD_OR_CODE_RE)) {
    const tag = match[2]?.toLowerCase()
    collect(match.index)
    if (tag === undefined) {
      if (stack.length === 0) parts.push(match[0])
    } else if (match[1] === '') stack.push(tag)
    else if (stack.at(-1) === tag) stack.pop()
    start = match.index + match[0].length
  }
  collect(raw.length)
  const text = parts.join('').trim().replace(LEADING_WRAPPER_RE, '').replace(TRAILING_WRAPPER_CLOSE_RE, '').trim()
  return { text, hiddenHeadingInScratchpad }
}
