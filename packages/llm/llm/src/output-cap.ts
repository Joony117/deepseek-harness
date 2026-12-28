/**
 * Output cap fitting for an LLM request inside its model's context window.
 *
 * The input is an estimate, so part of the room it leaves stays unused: a
 * quarter of the room, at most 32,768 tokens.
 *
 * @module
 */

import { CONTEXT_WINDOW_EXCEEDED_CODE, HarnessError } from './error.ts'
import type { ContentBlock, GenerateOptions, ImageBlock, LlmImageRequestPricing, Message } from './types.ts'

/** Fixed text-density estimate used when pricing a request's input. */
const CHARS_PER_TOKEN = 4

/** Per-block structural overhead for JSON framing and type tags. */
const BLOCK_OVERHEAD = 4

/** Role-field framing overhead added to every priced message. */
const ROLE_OVERHEAD = 4

/** Largest part of the room held back for estimate error. */
const MARGIN_TOKENS = 32_768

/** The margin is one part in this many of the room, up to {@link MARGIN_TOKENS}. */
const MARGIN_ROOM_SHARE = 4

/** Smallest output cap a request is lowered to. */
const MIN_REQUEST_TOKENS = 1_024

/* jscpd:ignore-start -- same heuristic as dsh-token-meter's estimate.ts; that package depends on this one */
/** Price content blocks under the fixed density heuristic. */
function estimateContent(blocks: readonly ContentBlock[], images?: ImageBlock[]): number {
  let tokens = 0
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
      case 'reasoning':
        tokens += Math.ceil(block.text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
        break
      case 'tool-call':
        tokens += Math.ceil(block.name.length / CHARS_PER_TOKEN)
          + Math.ceil(block.arguments.length / CHARS_PER_TOKEN)
          + BLOCK_OVERHEAD
        break
      case 'image': {
        if (images !== undefined) {
          images.push(block)
          break
        }
        const { offloaded: _offloaded, ...reference } = block
        tokens += BLOCK_OVERHEAD + Math.ceil(JSON.stringify(reference).length / CHARS_PER_TOKEN)
        break
      }
      default:
        tokens += BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN)
    }
  }
  return tokens
}

/** Price a system-role message as plain text with blank-line separators and role framing. */
function estimateSystemMessage(message: Message): number {
  let characters = 0
  for (const block of message.content) {
    const text = block.type === 'text' ? block.text.trim() : JSON.stringify(block)
    if (text.length === 0) continue
    if (characters > 0) characters += 2
    characters += text.length
  }
  return characters === 0 ? 0 : Math.ceil(characters / CHARS_PER_TOKEN) + ROLE_OVERHEAD
}
/* jscpd:ignore-end */

/**
 * Heuristically estimate the input tokens of a request from its system prompt,
 * messages, and tool schemas.
 * @param options - request fields contributing to prompt input.
 * @param pricing - ordered image occurrence prices for the projected request, when available.
 * @returns estimated input token count.
 */
export function estimateRequestInputTokens(
  options: Pick<GenerateOptions, 'system' | 'messages' | 'tools'>,
  pricing?: LlmImageRequestPricing,
): number {
  const images: ImageBlock[] = []
  let tokens = 0
  if (options.system !== undefined && options.system.length > 0) {
    tokens += Math.ceil(options.system.length / CHARS_PER_TOKEN) + ROLE_OVERHEAD
  }
  for (const message of options.messages) {
    if (message.role === 'system') {
      tokens += estimateSystemMessage(message)
    } else {
      tokens += estimateContent(message.content, pricing === undefined ? undefined : images) + ROLE_OVERHEAD
    }
  }
  if (pricing !== undefined && images.length > 0) {
    const prices = pricing.priceImages(images)
    if (prices.length !== images.length) {
      throw new HarnessError(`Expected ${images.length} image prices, received ${prices.length}`, 'INVALID_MODEL_INFO')
    }
    for (const price of prices) {
      if (!Number.isFinite(price.visualTokens) || price.visualTokens < 0 || typeof price.text !== 'string') {
        throw new HarnessError('Invalid image price for request', 'INVALID_MODEL_INFO')
      }
      tokens += price.visualTokens + estimateContent([{ type: 'text', text: price.text }])
    }
  }
  if (options.tools !== undefined && options.tools.length > 0) {
    tokens += Math.ceil(JSON.stringify(options.tools).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
  }
  return tokens
}

/**
 * Output cap for one request.
 * @param maxTokens - configured cap.
 * @param contextWindow - context window of the request's model.
 * @param inputTokens - estimated input of the request.
 * @param minRequestTokens - smallest valid output cap for the active wire mode; defaults to 1,024.
 * @returns the fitted cap, reserving at least the lesser of `minRequestTokens` (at least 1,024 when supplied) and `maxTokens`.
 * @throws CONTEXT_WINDOW_EXCEEDED when even that minimum does not fit.
 */
export function fittedRequestCap(
  maxTokens: number,
  contextWindow: number,
  inputTokens: number,
  minRequestTokens = MIN_REQUEST_TOKENS,
): number {
  const room = contextWindow - inputTokens
  const minimum = Math.min(Math.max(MIN_REQUEST_TOKENS, minRequestTokens), maxTokens)
  if (room < minimum) {
    throw new HarnessError(
      `Estimated input of ${inputTokens} tokens leaves fewer than ${minimum} output tokens in the ${contextWindow}-token context window`,
      CONTEXT_WINDOW_EXCEEDED_CODE,
    )
  }
  const fitted = Math.min(maxTokens, Math.floor(room - Math.min(MARGIN_TOKENS, room / MARGIN_ROOM_SHARE)))
  return Math.max(minimum, fitted)
}

/**
 * Compute the output cap for one request inside its model's context window.
 * @param options - request fields (`system`, `messages`, `tools`, `maxTokens`).
 * @param contextWindow - context window of the request's model, if known.
 * @param pricing - image pricing bound to the dispatch route, when available.
 * @param minRequestTokens - smallest valid output cap for the active wire mode, when above the 1,024 floor.
 * @param calibratedInputTokens - provider-calibrated input for this request, used only if finite and above the heuristic.
 * @returns the fitted cap, or `options.maxTokens` unchanged when `maxTokens` or `contextWindow` is absent.
 */
export function fitOutputCap(
  options: Pick<GenerateOptions, 'system' | 'messages' | 'tools' | 'maxTokens'>,
  contextWindow: number | undefined,
  pricing?: LlmImageRequestPricing,
  minRequestTokens?: number,
  calibratedInputTokens?: number,
): number | undefined {
  const configured = options.maxTokens
  if (configured === undefined || contextWindow === undefined) return configured
  const estimated = estimateRequestInputTokens(options, pricing)
  const effectiveInputTokens = calibratedInputTokens !== undefined
    && Number.isFinite(calibratedInputTokens) && calibratedInputTokens > estimated
    ? calibratedInputTokens
    : estimated
  return fittedRequestCap(configured, contextWindow, effectiveInputTokens, minRequestTokens)
}
