/** Incremental reads from bounded, live byte streams. */
import { describe, expect, it, vi } from 'vitest'
import { OutputCollector } from '../src/output.ts'

describe('incremental output', () => {
  it.each(['é', '界', '🚀'])('keeps every split of %s at the reader offset until complete', (text) => {
    const bytes = Buffer.from(text)
    for (let split = 1; split < bytes.length; split++) {
      const collector = new OutputCollector(32, 'utf8', undefined)
      collector.push(Buffer.from('A'))
      collector.push(bytes.subarray(0, split))
      const head = collector.readFrom(0)
      expect(head).toEqual({ text: 'A', nextOffset: 1, lossy: false })
      expect(collector.readFrom(head.nextOffset)).toEqual({ ...head, text: '' })
      collector.push(bytes.subarray(split))
      expect(collector.readFrom(head.nextOffset)).toEqual({ text, nextOffset: bytes.length + 1, lossy: false })
      expect(collector.readFrom(0).text).toBe('A' + text)
    }
  })

  it('flushes an incomplete final sequence on seal without a spill file', () => {
    const collector = new OutputCollector(4, 'tail', undefined)
    collector.push(Buffer.from('abcdef'))
    collector.push(Buffer.from([0xf0, 0x9f]))
    expect(collector.readFrom(0)).toEqual({ text: 'ef', nextOffset: 6, lossy: true })
    collector.seal()
    expect(collector.readFrom(6)).toEqual({ text: '�', nextOffset: 8, lossy: false })
    expect(collector.readFrom(0).text).toBe(collector.finalize().text)
  })

  it('consumes malformed bytes immediately and never stalls on orphan continuations', () => {
    for (const bytes of [[0xc0], [0x80], [0xed, 0xa0], [0xf4, 0x90], [0xf0, 0x80], [0xe0, 0x80], [0xff]]) {
      const collector = new OutputCollector(10, 'invalid', undefined)
      const chunk = Buffer.from(bytes)
      collector.push(chunk)
      expect(collector.readFrom(0)).toEqual({ text: chunk.toString(), nextOffset: bytes.length, lossy: false })
    }
  })

  it('skips old chunks on empty and small reads and joins only the requested suffix', () => {
    const collector = new OutputCollector(1024, 'suffix', undefined)
    collector.push(Buffer.alloc(1000, 65))
    collector.push(Buffer.from('0123'))
    collector.push(Buffer.from('45'))
    const concat = vi.spyOn(Buffer, 'concat')
    try {
      const empty = collector.readFrom(1006)
      const last = collector.readFrom(1005)
      const calls = concat.mock.calls.length
      const suffix = collector.readFrom(1002)
      const sizes = concat.mock.calls.map(([parts]) => parts.reduce((sum, chunk) => sum + chunk.length, 0))
      expect(empty.text).toBe('')
      expect(last.text).toBe('5')
      expect(suffix.text).toBe('2345')
      expect(calls).toBe(0)
      expect(sizes.every(size => size <= 4)).toBe(true)
    } finally {
      concat.mockRestore()
    }
  })
})
