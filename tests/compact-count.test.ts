import { describe, expect, it } from 'vitest'
import { compactCount } from '../src/renderer/ui'

describe('compactCount', () => {
  it('keeps small counts exact and shortens large ones, rounding down', () => {
    expect([0, 7, 999, 1000, 1049, 1250, 9999, 10000, 14415, 42720, 999999, 1000000, 2650000].map(compactCount)).toEqual([
      '0', '7', '999', '1k', '1k', '1.2k', '9.9k', '10k', '14k', '42k', '999k', '1M', '2.6M'
    ])
  })
})
