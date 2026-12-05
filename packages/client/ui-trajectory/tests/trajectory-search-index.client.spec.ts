/** Search tracks the latest finalized and streaming layouts without indexing idle views. */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { TrajectoryTurnModel } from '../src/client/layout.ts'
import * as previews from '../src/client/trajectory-preview.ts'
import { trajectoryRecordId, type TrajectoryCellProps } from '../src/client/trajectory-record.ts'
import { TrajectorySearchIndex } from '../src/client/trajectory-search-index.ts'

function messageCell(sourceSeq: number, text: string): TrajectoryCellProps {
  return {
    index: sourceSeq,
    kind: 'message',
    text,
    timeSeconds: null,
    sourceSeq,
    messageSource: { role: 'user', content: text },
  }
}

function layouts(...cells: readonly TrajectoryCellProps[]): readonly (readonly TrajectoryTurnModel[])[] {
  return [[{ turn: 1, groups: [{ title: 'Messages', cells }] }]]
}

describe('TrajectorySearchIndex', () => {
  it('skips serialization until a nonblank query and reuses the same layout across queries', () => {
    const index = new TrajectorySearchIndex()
    const toJSON = vi.fn(() => ({ source: 'copied' }))
    const cell = { ...messageCell(1, 'find the needle'), messageSource: { toJSON } }
    const current = layouts(cell)
    expect(index.update(current)).toBe(true)
    expect(index.update(current)).toBe(false)
    expect(index.search('')).toBeNull()
    expect(index.search('   \t ')).toBeNull()
    expect(toJSON).not.toHaveBeenCalled()
    expect(index.search('  NEEDLE   copied ')).toEqual(new Set([trajectoryRecordId(cell)]))
    expect(index.update(current)).toBe(false)
    expect(index.search('copied missing')).toEqual(new Set())
    expect(toJSON).toHaveBeenCalledOnce()
  })

  it('skips superseded layouts and removes records left out of the latest layout', () => {
    const index = new TrajectorySearchIndex()
    const first = messageCell(1, 'first')
    const last = messageCell(3, 'last')
    const toJSON = vi.fn(() => 'unused')
    index.update(layouts(first))
    expect(index.search('first')).toEqual(new Set([trajectoryRecordId(first)]))
    index.update(layouts({ ...messageCell(2, 'middle'), messageSource: { toJSON } }))
    expect(index.search(' ')).toBeNull()
    index.update(layouts(last))
    expect(index.search('last')).toEqual(new Set([trajectoryRecordId(last)]))
    expect(index.search('first')).toEqual(new Set())
    expect(index.search('middle')).toEqual(new Set())
    expect(toJSON).not.toHaveBeenCalled()
  })

  it('replaces edited text under the same id across finalized and streaming slices and skips request anchors', () => {
    const index = new TrajectorySearchIndex()
    const fixed = messageCell(1, 'shared final')
    const live = messageCell(2, 'shared draft')
    const anchor = { ...messageCell(3, 'shared anchor'), requestOnly: true }
    const finalized = layouts(fixed, anchor)
    index.update([...finalized, ...layouts(live)])
    expect(index.search('shared')).toEqual(new Set([trajectoryRecordId(fixed), trajectoryRecordId(live)]))
    index.update([...finalized, ...layouts(messageCell(2, 'shared revised'))])
    expect(index.search('draft')).toEqual(new Set())
    expect(index.search('revised')).toEqual(new Set([trajectoryRecordId(live)]))
    expect(index.search('final')).toEqual(new Set([trajectoryRecordId(fixed)]))
  })

  it('reuses unchanged Markdown previews and retries a failed preview on the next query', () => {
    const preview = vi.spyOn(previews, 'trajectoryPreviewText')
    onTestFinished(() => { preview.mockRestore() })
    const index = new TrajectorySearchIndex()
    const cell = { ...messageCell(1, 'fixed'), previewMarkdown: '**initial**' }
    const matches = new Set([trajectoryRecordId(cell)])
    index.update(layouts(cell))
    expect(index.search(' ')).toBeNull()
    expect(preview).not.toHaveBeenCalled()
    expect(index.search('initial')).toEqual(matches)
    index.update(layouts({ ...cell }, messageCell(2, 'new')))
    expect(index.search('initial')).toEqual(matches)
    expect(preview).toHaveBeenCalledOnce()

    index.update(layouts({ ...cell, previewMarkdown: '**edited**' }))
    preview.mockImplementationOnce(() => { throw new Error('preview failed') })
    expect(() => index.search('edited')).toThrow('preview failed')
    expect(index.search('edited')).toEqual(matches)
    expect(index.search('initial')).toEqual(new Set())
    expect(preview).toHaveBeenCalledTimes(3)
  })

  it('matches prompt message notices and invalidates edits to that field alone', () => {
    const index = new TrajectorySearchIndex()
    const config = { provider: 'test', model: 'test' }
    const cell: TrajectoryCellProps = {
      ...messageCell(1, 'instructions'),
      kind: 'system',
      messageSource: { name: 'origin' },
      promptDetail: { config, system: 'current', tools: [] },
      previousPromptDetail: { config, system: 'earlier', tools: [] },
      promptMessageDetail: { changes: [], notices: ['withdrawn'], reset: false },
    }
    index.update(layouts(cell))
    const id = trajectoryRecordId(cell)
    expect(index.search('origin current earlier withdrawn')).toEqual(new Set([id]))
    index.update(layouts({ ...cell, promptMessageDetail: { changes: [], notices: ['restored'], reset: true } }))
    expect(index.search('withdrawn')).toEqual(new Set())
    expect(index.search('restored')).toEqual(new Set([id]))
  })
})
