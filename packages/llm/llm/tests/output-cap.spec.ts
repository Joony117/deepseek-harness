/** Unit tests for fitted output caps in {@link @deepseek-ai/dsh-llm}. */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  calibratedInputTokensOf, CONTEXT_WINDOW_EXCEEDED_CODE, createAssistantMessage, createDeveloperMessage,
  createMessage, createSystemMessage, createUserMessage, LlmAdapter, markCalibratedInputTokens,
} from '../src/index.ts'
import type { FinishReason, GenerateOptions, LlmResolvedModelInfo, PreparedAdapterCall, StreamChunk } from '../src/index.ts'
import { estimateRequestInputTokens, fitOutputCap, fittedRequestCap } from '../src/output-cap.ts'

describe('fittedRequestCap', () => {
  it.each([
    { name: 'keeps the configured cap when room minus margin fits', maxTokens: 256_000, contextWindow: 1_000_000, inputTokens: 600_000, cap: 256_000 },
    { name: 'holds back the 32,768-token margin ceiling for large rooms', maxTokens: 256_000, contextWindow: 1_000_000, inputTokens: 800_000, cap: 167_232 },
    { name: 'holds back a quarter of smaller rooms', maxTokens: 64_000, contextWindow: 100_000, inputTokens: 80_000, cap: 15_000 },
    { name: 'uses the floor when it fits exactly', maxTokens: 64_000, contextWindow: 100_000, inputTokens: 98_976, cap: 1_024 },
    { name: 'keeps a configured cap below 1,024 when it fits', maxTokens: 512, contextWindow: 100_000, inputTokens: 99_488, cap: 512 },
  ])('$name', ({ maxTokens, contextWindow, inputTokens, cap }) => {
    expect(fittedRequestCap(maxTokens, contextWindow, inputTokens)).toBe(cap)
  })
})

describe('fitOutputCap', () => {
  it('uses the larger finite input estimate and keeps the minimum-output check', () => {
    const options = { system: 'a'.repeat((24_000 - 4) * 4), messages: [], maxTokens: 8_192 }
    expect(estimateRequestInputTokens(options)).toBe(24_000)
    for (const calibrated of [undefined, 23_000, 24_000, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(fitOutputCap(options, 32_768, undefined, undefined, calibrated)).toBe(6_576)
    }
    expect(fitOutputCap(options, 32_768, undefined, undefined, 29_000)).toBe(2_826)
    expect(() => fitOutputCap(options, 32_768, undefined, 4_096, 29_000))
      .toThrow(expect.objectContaining({ code: CONTEXT_WINDOW_EXCEEDED_CODE }))
  })

  it('returns the configured cap unchanged when maxTokens or contextWindow is absent', () => {
    const messages = [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })]
    expect(fitOutputCap({ messages }, 10_000)).toBeUndefined()
    expect(fitOutputCap({ messages, maxTokens: 4_000 }, undefined)).toBe(4_000)
  })

  it('prices system prompt, messages, and tool schemas when fitting the cap', () => {
    const messages = [
      createSystemMessage('sys'),
      createUserMessage({ content: [{ type: 'text', text: 'a'.repeat(4_000) }], source: { kind: 'user' } }),
    ]
    const tools = [{ name: 't', description: 'd', parameters: { type: 'object' } }]
    const inputTokens = estimateRequestInputTokens({ system: 'outer', messages, tools })
    expect(inputTokens).toBeGreaterThan(1_000)
    expect(fitOutputCap({ system: 'outer', messages, tools, maxTokens: 3_000 }, 4_000))
      .toBe(fittedRequestCap(3_000, 4_000, inputTokens))
  })
})

describe('estimateRequestInputTokens', () => {
  it('prices a system message as its trimmed text joined by blank lines, without per-block overhead', () => {
    const system = createMessage({
      role: 'system',
      content: [{ type: 'text', text: ' abcd ' }, { type: 'text', text: ' ' }, { type: 'text', text: 'efgh' }],
      source: { kind: 'system-prompt' },
    })
    expect(estimateRequestInputTokens({ messages: [system] })).toBe(Math.ceil('abcd\n\nefgh'.length / 4) + 4)
  })

  it('prices a system message without text to zero', () => {
    expect(estimateRequestInputTokens({ messages: [createSystemMessage('')] })).toBe(0)
  })

  it('prices an image by the JSON length of its reference, without the offload mark', () => {
    const attachment = {
      attachmentId: brandString<AttachmentId>(`sha256:${'a'.repeat(64)}`),
      mediaType: 'image/png',
      bytes: 1,
      width: 1,
      height: 1,
    } as const
    const user = createUserMessage({ content: [{ type: 'image', attachment, offloaded: true }], source: { kind: 'user' } })
    expect(estimateRequestInputTokens({ messages: [user] }))
      .toBe(Math.ceil(JSON.stringify({ type: 'image', attachment }).length / 4) + 4 + 4)
  })

  it('counts repeated images and offloaded handles in request order', () => {
    const attachment = {
      attachmentId: brandString<AttachmentId>(`sha256:${'a'.repeat(64)}`),
      mediaType: 'image/png', bytes: 75_000, width: 1_024, height: 768,
    } as const
    const image = { type: 'image', attachment } as const
    const content = [image, { ...image, offloaded: true as const }, image]
    const messages = [createUserMessage({ content, source: { kind: 'user' } })]
    const input = estimateRequestInputTokens({ messages }, {
      priceImages(images) {
        expect(images).toEqual(content)
        return images.map(block => ({ text: 'name', visualTokens: block.offloaded ? 0 : 1_372 }))
      },
    })
    expect(input).toBe(4 + 3 * 5 + 2 * 1_372)
    expect(() => estimateRequestInputTokens({ messages }, { priceImages: () => [] })).toThrow(/3 image prices/)
    for (const visualTokens of [-1, Number.NaN]) {
      expect(() => estimateRequestInputTokens({ messages }, {
        priceImages: images => images.map(() => ({ visualTokens, text: '' })),
      })).toThrow(/Invalid image price/)
    }
  })

  it('prices a block outside text, reasoning, tool calls, and images by its JSON length', () => {
    const block = { type: 'tool-removal', toolName: 'read' } as const
    const json = Math.ceil(JSON.stringify(block).length / 4)
    const system = createMessage({ role: 'system', content: [block], source: { kind: 'system-prompt' } })
    expect(estimateRequestInputTokens({ messages: [system] })).toBe(json + 4)
    const user = createUserMessage({ content: [block], source: { kind: 'user' } })
    expect(estimateRequestInputTokens({ messages: [user] })).toBe(json + 4 + 4)
  })
})

/** Finishes every dispatched reply with the supplied reason. */
class FinishingAdapter extends LlmAdapter {
  readonly sentCaps: (number | undefined)[] = []

  constructor(private readonly reason: FinishReason, private readonly contextWindow: number) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: this.contextWindow } })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.sentCaps.push(options.maxTokens)
    yield { type: 'finish', reason: this.reason }
  }
}

describe('LlmRuntime output cap', () => {
  async function dispatch(adapter: FinishingAdapter, options: GenerateOptions) {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['fitted'], adapter)
    try {
      let finished: FinishReason | undefined
      for await (const chunk of ctx.llm.stream(options)) {
        if (chunk.type === 'finish') finished = chunk.reason
      }
      return { adapter, reason: finished }
    } finally {
      await ctx.fiber.dispose()
    }
  }

  /** Stream one request of about `inputTokens` estimated input and return the adapter and the finish reason. */
  async function finish(reason: FinishReason, inputTokens: number, contextWindow = 10_000, maxTokens = 4_000) {
    const messages = [createUserMessage({ content: [{ type: 'text', text: 'a'.repeat(inputTokens * 4) }], source: { kind: 'user' } })]
    return dispatch(new FinishingAdapter(reason, contextWindow), { provider: 'fitted', model: 'fitted', messages, maxTokens })
  }

  const route = { provider: 'fitted', model: 'chat' }

  it.each([
    { measured: route, cap: 2_826 },
    { measured: { ...route, provider: 'other' }, cap: 6_576 },
    { measured: { ...route, model: 'other' }, cap: 6_576 },
  ])('fits a frozen request with adapter defaults against $measured only on the same route', async ({ measured, cap }) => {
    class DefaultCapAdapter extends FinishingAdapter {
      override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return { ...await super.resolveModel(provider, model), defaultMaxTokens: 8_192 }
      }
    }
    const options = Object.freeze({ ...route, messages: [createSystemMessage('a'.repeat((24_000 - 4) * 4))] })
    markCalibratedInputTokens(options, measured, 29_000)
    expect(calibratedInputTokensOf(options)).toEqual({ ...measured, inputTokens: 29_000 })
    expect(calibratedInputTokensOf({ ...options })).toBeUndefined()
    const { adapter, reason } = await dispatch(new DefaultCapAdapter({ kind: 'max-tokens' }, 32_768), options)
    expect(adapter.sentCaps).toEqual([cap])
    expect(reason).toEqual({ kind: 'max-tokens', maxTokens: cap })
  })

  it('prices the visible replay when the adapter removes foreign reasoning', async () => {
    const source = { provider: 'foreign', model: 'previous' }
    const text = { type: 'text', text: 'Visible answer.' } as const
    const reply = createAssistantMessage({ source, content: [{ type: 'reasoning', text: 'x'.repeat(96_000) }, text] })
    class ReplayAdapter extends FinishingAdapter {
      override async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
        return {
          ...await super.prepareCall(provider, model),
          projectForPricing: options => ({ ...options, messages: [{ ...reply, content: [text] }] }),
        }
      }
    }
    const options = { ...route, messages: [reply], maxTokens: 8_192 }
    markCalibratedInputTokens(options, route, 29_000)
    const { adapter } = await dispatch(new ReplayAdapter({ kind: 'stop' }, 32_768), options)
    expect(adapter.sentCaps).toEqual([8_192])
  })

  it('discards calibration when route projection drops messages or changes tool declarations', async () => {
    const update = createDeveloperMessage({
      source: { kind: 'tool-registry' }, content: [{ type: 'tool-removal', toolName: 'read' }],
    })
    const tool = { name: 'read', description: 'Read', parameters: {}, deferLoading: true } as const
    for (const input of [{ messages: [update] }, { messages: [], tools: [tool] }]) {
      const options = { ...route, ...input, maxTokens: 8_192 }
      markCalibratedInputTokens(options, route, 29_000)
      const { adapter } = await dispatch(new FinishingAdapter({ kind: 'stop' }, 32_768), options)
      expect(adapter.sentCaps).toEqual([8_192])
    }
  })

  it.each([204_800, 262_144])('rejects an unfittable minimum before dispatch in a %i-token window', async (window) => {
    for (const [room, configured] of [[-1, 49_152], [0, 49_152], [512, 49_152], [1_023, 49_152], [511, 512]] as const) {
      const { adapter, reason } = await finish({ kind: 'stop' }, window - room - 8, window, configured)
      expect(adapter.sentCaps).toEqual([])
      expect(reason).toMatchObject({ kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } })
    }
    for (const [room, configured] of [[1_024, 49_152], [512, 512]] as const) {
      const { adapter, reason } = await finish({ kind: 'stop' }, window - room - 8, window, configured)
      expect(adapter.sentCaps).toEqual([room])
      expect(reason).toEqual({ kind: 'stop' })
    }
  })

  it('uses the image price captured with a prepared route at the final dispatch boundary', async () => {
    class PricedAdapter extends FinishingAdapter {
      visualTokens = 1_372

      override async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
        const visualTokens = this.visualTokens
        return {
          ...await super.prepareCall(provider, model),
          imageRequestPricing: () => ({ priceImages: images => images.map(() => ({ visualTokens, text: 'name' })) }),
        }
      }
    }

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    // One role, the handle and the image leave exactly 512 tokens.
    const adapter = new PricedAdapter({ kind: 'stop' }, 4 + 5 + 1_372 + 512)
    ctx.llm.registerAdapter(['fitted'], adapter)
    try {
      const call = await ctx.llm.prepareCall({ provider: 'fitted', model: 'vision', maxTokens: 1_500 })
      adapter.visualTokens = 0
      const messages = [createUserMessage({
        source: { kind: 'user' },
        content: [{
          type: 'image', attachment: {
            attachmentId: brandString<AttachmentId>(`sha256:${'a'.repeat(64)}`),
            mediaType: 'image/png', bytes: 75_000, width: 1_024, height: 768,
          },
        }],
      })]
      const chunks: StreamChunk[] = []
      for await (const chunk of call.stream({ ...call.config, messages })) chunks.push(chunk)
      expect(chunks).toMatchObject([{ type: 'finish', reason: {
        kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE },
      } }])
      expect(adapter.sentCaps).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports the lowered cap on a reply cut at it', async () => {
    const { adapter, reason } = await finish({ kind: 'max-tokens' }, 8_000)
    const [lowered] = adapter.sentCaps
    expect(lowered).toBeLessThan(4_000)
    expect(reason).toEqual({ kind: 'max-tokens', maxTokens: lowered })
  })

  it('leaves a reply cut at the request cap without a reported cap', async () => {
    const { adapter, reason } = await finish({ kind: 'max-tokens' }, 1_000)
    expect(adapter.sentCaps).toEqual([4_000])
    expect(reason).toEqual({ kind: 'max-tokens' })
  })

  it('leaves a reply that ends within the lowered cap unchanged', async () => {
    const { adapter, reason } = await finish({ kind: 'stop' }, 8_000)
    expect(adapter.sentCaps[0]).toBeLessThan(4_000)
    expect(reason).toEqual({ kind: 'stop' })
  })
})
