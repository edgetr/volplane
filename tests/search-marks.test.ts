import { describe, expect, it } from 'vitest'
import { markedRuns, searchWords } from '../src/shared/search'

describe('search marks', () => {
  it('reads the words a search asked for, by where they apply', () => {
    const words = searchWords('linkedin "iş ilanı" subject:Fatura from:ayşe is:unread')!
    expect([...words.any]).toEqual(['linkedin', 'is', 'ilanı'])
    expect([...words.subject]).toEqual(['fatura'])
    expect([...words.from]).toEqual(['ayse'])
    expect(searchWords('in:sent')).toBeNull()
    expect(searchWords('"')).toBeNull()
  })
  it('marks whole words whatever their case or diacritics, and nothing inside other words', () => {
    const { any } = searchWords('linkedin iş')!
    expect(markedRuns('LinkedIn İş İlanı: linkedinjobs', any)).toEqual([
      { text: 'LinkedIn', marked: true },
      { text: ' ', marked: false },
      { text: 'İş', marked: true },
      { text: ' İlanı: linkedinjobs', marked: false }
    ])
    expect(markedRuns('Nothing here', any)).toEqual([{ text: 'Nothing here', marked: false }])
  })
})
