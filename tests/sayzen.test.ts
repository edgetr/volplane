import { expect, it } from 'vitest'
import { followUpLabels } from '../src/renderer/sayzen'

const header = 'Follow-ups from Sayzen'
const prefix = header + '\n- [ ] '

it('preserves duplicate labels, accents and spacing with LF or CRLF and one optional line ending', () => {
  const label = 'İpek  👋  e\u0301'
  const text = prefix + label + '\n- [ ] ' + label
  for (const ending of ['\n', '\r\n']) {
    const payload = text.replaceAll('\n', ending)
    expect(followUpLabels(payload)).toEqual([label, label])
    expect(followUpLabels(payload + ending)).toEqual([label, label])
    expect(followUpLabels(payload + ending + ending)).toBeNull()
  }
})

it('requires the complete marker and exclusively open, nonblank, single-line tasks', () => {
  for (const text of [
    header,
    header + ':\n- [ ] A',
    ' ' + prefix + 'A',
    header + '\n\n- [ ] A',
    header + '\r- [ ] A',
    prefix + 'A\nextra',
    prefix + 'A\n- [x] B',
    prefix + 'A\n- [ ]B',
    prefix + 'A\n- [ ] ',
    prefix + ' ',
    prefix + '\u00a0'
  ])
    expect(followUpLabels(text)).toBeNull()
  for (const control of ['\0', '\t', '\r', '\x1f', '\x7f', '\x80', '\x9f', '\u2028', '\u2029'])
    expect(followUpLabels(prefix + 'A\n- [ ] B' + control + 'C')).toBeNull()
})

it('bounds the whole LF payload by task count and UTF-8 bytes', () => {
  const line = '\n- [ ] A'
  expect(followUpLabels(header + line.repeat(100))).toHaveLength(100)
  expect(followUpLabels(header + line.repeat(101))).toBeNull()
  const label = '👋' + 'a'.repeat(32_768 - prefix.length - 4)
  const windows = (prefix + label).replace('\n', '\r\n')
  expect(followUpLabels(windows + '\r\n')).toEqual([label])
  expect(followUpLabels(windows + 'a')).toBeNull()
})
