import { expect, it } from 'vitest'
import { headerAddresses, parseSearch } from '../src/shared/search'

it('reads is:, in:, to: and subject: as Gmail does, in any case', () => {
  const parsed = parseSearch('IS:Unread is:read is:starred is:important in:inbox In:Sent')
  expect(parsed.groups).toEqual([
    [
      { kind: 'label', value: 'UNREAD' },
      { kind: 'notLabel', value: 'UNREAD' },
      { kind: 'label', value: 'STARRED' },
      { kind: 'label', value: 'IMPORTANT' },
      { kind: 'label', value: 'INBOX' },
      { kind: 'label', value: 'SENT' }
    ]
  ])
  expect(parsed.gmail).toBe('is:unread is:read is:starred is:important in:inbox in:sent')
  expect(
    parseSearch('To:ana@example.test subject:"weekly notes" From:me OR Has:Attachment')
  ).toEqual({
    groups: [
      [
        { kind: 'to', value: 'ana@example.test' },
        { kind: 'subject', value: 'weekly notes' },
        { kind: 'from', value: 'me' }
      ],
      [{ kind: 'attachment', value: '' }]
    ],
    gmail: 'to:ana@example.test subject:"weekly notes" from:me OR has:attachment'
  })
})

it('refuses operators it cannot run on the downloaded mail', () => {
  expect(() => parseSearch('is:snoozed')).toThrow()
  expect(() => parseSearch('in:trash')).toThrow()
  expect(() => parseSearch('label:work')).toThrow()
  expect(() => parseSearch('to:')).toThrow()
  expect(() => parseSearch('subject:*')).toThrow()
  expect(() => parseSearch('subject:a:b')).toThrow()
  // Words that only look like operators stay words.
  expect(parseSearch('today constructor').groups).toEqual([
    [
      { kind: 'text', value: 'today' },
      { kind: 'text', value: 'constructor' }
    ]
  ])
})

it('reads only the mailbox addresses of a header, never a name or a longer address', () => {
  expect(
    headerAddresses(
      '"owner@example.test" <other@example.test>, Notowner <notowner@example.test>, owner@example.test.evil.invalid'
    )
  ).toEqual(['other@example.test', 'notowner@example.test', 'owner@example.test.evil.invalid'])
  expect(
    headerAddresses('"Süren, Gökay" <Owner@Example.test>; Süren, Ana <ana@example.test>')
  ).toEqual(['owner@example.test', 'ana@example.test'])
  expect(headerAddresses('undisclosed-recipients:;')).toEqual([])
  // Comments count for nothing; a group's members count.
  expect(
    headerAddresses('other@example.test (forwarded to <owner@example.test>, owner@example.test)')
  ).toEqual(['other@example.test'])
  expect(
    headerAddresses('Team: owner@example.test, "A, B" <b@example.test>;, c@example.test')
  ).toEqual(['owner@example.test', 'b@example.test', 'c@example.test'])
  expect(headerAddresses('"unclosed <owner@example.test>')).toEqual([])
})
