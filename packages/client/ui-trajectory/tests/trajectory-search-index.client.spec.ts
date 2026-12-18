import { describe, expect, it, vi } from 'vitest'
import type { TrajectoryTurnModel } from '../src/client/layout.ts'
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
  it('materializes no entries for an empty query', () => {
    const index = new TrajectorySearchIndex()
    const stringify = vi.spyOn(JSON, 'stringify')
    const cell = messageCell(1, 'find the needle')
    const current = layouts(cell)
    expect(index.update(current)).toBe(true)
    expect(index.update(current)).toBe(false)
    expect(index.search('')).toBeNull()
    expect(stringify).not.toHaveBeenCalled()
    expect(index.search('needle')).toEqual(new Set([trajectoryRecordId(cell)]))
    expect(stringify).toHaveBeenCalledTimes(1)
    expect(index.search('needle')).toEqual(new Set([trajectoryRecordId(cell)]))
    expect(stringify).toHaveBeenCalledTimes(1)
    stringify.mockRestore()
  })

  it('matches eagerly queried results after records changed while unqueried', () => {
    const alpha = messageCell(1, 'alpha record')
    const beta = messageCell(2, 'beta record')
    const eager = new TrajectorySearchIndex()
    eager.update(layouts(alpha))
    expect(eager.search('alpha')).toEqual(new Set([trajectoryRecordId(alpha)]))
    eager.update(layouts(beta))
    const eagerBeta = eager.search('beta')
    expect(eagerBeta).toEqual(new Set([trajectoryRecordId(beta)]))

    const lazy = new TrajectorySearchIndex()
    lazy.update(layouts(alpha))
    lazy.update(layouts(beta))
    expect(lazy.search('beta')).toEqual(eagerBeta)
    expect(lazy.search('alpha')).toEqual(new Set())
  })

  it('reparses one record when its source changes and keeps unchanged records', () => {
    const index = new TrajectorySearchIndex()
    const cell = messageCell(1, 'first text')
    const id = trajectoryRecordId(cell)
    index.update(layouts(cell))
    expect(index.search('first')).toEqual(new Set([id]))
    index.update(layouts(cell))
    expect(index.search('first')).toEqual(new Set([id]))
    index.update(layouts(messageCell(1, 'second text')))
    expect(index.search('first')).toEqual(new Set())
    expect(index.search('second')).toEqual(new Set([id]))
  })
})
