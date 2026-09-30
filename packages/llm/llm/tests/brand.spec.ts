/** Public tool-call identifier compatibility for provider plugins. */
import { expect, expectTypeOf, it } from 'vitest'
import { CallId, ToolCallId } from '@deepseek-ai/dsh-llm'

it('exports CallId with the same brand and constructor as ToolCallId', () => {
  expectTypeOf<CallId>().toEqualTypeOf<ToolCallId>()
  expect(CallId).toBe(ToolCallId)
  expect(CallId('provider-call')).toBe('provider-call')
})
