// The fixtures here are synthetic (supplemental): Gmail FULL shapes of the mail the owner's cache
// showed broken, built without real mail content.
import { expect, it, vi } from 'vitest'
import { decodeThread } from '../src/main/mail/gmail'
const body = (parts: unknown[]) => ({
  id: 'thread',
  messages: [
    {
      id: 'message',
      threadId: 'thread',
      internalDate: '1',
      payload: { mimeType: 'multipart/mixed', parts }
    }
  ]
})
const text = {
  partId: '1',
  mimeType: 'text/plain',
  body: { data: Buffer.from('Türkçe leaf body').toString('base64url'), size: 18 }
}
const image = {
  partId: '2',
  mimeType: 'image/png',
  filename: 'image.png',
  headers: [{ name: 'Content-ID', value: '<image>' }],
  body: { attachmentId: 'provider-resource', size: 8 }
}
it('traverses a named/CID multipart container to its actual leaf resources', () => {
  const message = decodeThread(
    body([
      {
        partId: '0',
        mimeType: 'multipart/related',
        filename: 'container',
        headers: [{ name: 'Content-ID', value: '<container>' }],
        body: { size: 0 },
        parts: [text, image]
      }
    ])
  ).messages[0]!
  expect(message.text).toBe('Türkçe leaf body')
  expect(message.attachments).toEqual([
    {
      id: '2',
      filename: 'image.png',
      mimeType: 'image/png',
      contentId: 'image',
      contentDisposition: null,
      size: 8,
      available: true
    }
  ])
})
it('does not confuse an attached message body with the outer body but retains leaf attachments', () => {
  const message = decodeThread(
    body([
      text,
      {
        partId: '3',
        mimeType: 'message/rfc822',
        filename: 'forwarded.eml',
        body: { attachmentId: 'eml-resource', size: 100 },
        parts: [
          { ...text, partId: '3.1' },
          { ...image, partId: '3.2' }
        ]
      }
    ])
  ).messages[0]!
  expect(message.text).toBe('Türkçe leaf body')
  expect(message.attachments.map((a) => a.id)).toEqual(['3', '3.2'])
})
it('keeps the first of duplicate leaf CIDs and lists the rest as files, never failing the thread', () => {
  const message = decodeThread(body([image, { ...image, partId: 'other' }])).messages[0]!
  expect(message.attachments.map((file) => [file.id, file.contentId])).toEqual([
    ['2', 'image'],
    ['other', null]
  ])
})
it('keeps an ordinary attachment disposition independently of its Content-ID', () => {
  const message = decodeThread(
    body([
      text,
      {
        ...image,
        mimeType: 'text/plain',
        filename: 'ordinary.txt',
        headers: [
          ...image.headers,
          { name: 'Content-Disposition', value: 'attachment; filename="ordinary.txt"' }
        ]
      }
    ])
  ).messages[0]!
  expect(message.attachments[0]).toMatchObject({
    contentId: 'image',
    contentDisposition: 'attachment',
    filename: 'ordinary.txt'
  })
})

const data = (value: string | Buffer) => ({
  data: (typeof value === 'string' ? Buffer.from(value) : value).toString('base64url'),
  size: Buffer.byteLength(value)
})
const part = (
  partId: string,
  mimeType: string,
  value: string | Buffer,
  headers: { name: string; value: string }[] = [],
  filename = ''
) => ({ partId, mimeType, filename, headers, body: data(value) })
const decode = (payload: object) =>
  decodeThread({
    id: 'thread',
    messages: [{ id: 'message', threadId: 'thread', internalDate: '1', payload }]
  }).messages[0]!
it('reads body parts that carry a Content-ID as the body (LinkedIn, Notion), in any letter case', () => {
  const linkedin = decode({
    mimeType: 'multipart/alternative',
    parts: [
      part('0', 'text/plain', 'Plain', [{ name: 'Content-ID', value: '<text-body>' }]),
      part('1', 'text/html', '<p>Rich</p>', [{ name: 'Content-ID', value: '<html-body>' }])
    ]
  })
  expect([linkedin.text, linkedin.html, linkedin.attachments]).toEqual(['Plain', '<p>Rich</p>', []])
  const notion = decode({
    mimeType: 'MULTIPART/ALTERNATIVE',
    parts: [
      part('0', 'TEXT/HTML', '<p>Notion</p>', [
        { name: 'Content-ID', value: '<text/html.0b1c@mail.notion.so>' },
        { name: 'Content-Type', value: 'TEXT/HTML; charset=UTF-8' }
      ])
    ]
  })
  expect(notion.html).toBe('<p>Notion</p>')
  expect(notion.attachments).toEqual([])
})
it('lists a text part as a file only when its disposition or name makes it one', () => {
  const message = decode({
    mimeType: 'multipart/mixed',
    parts: [
      part('0', 'text/plain', 'Body'),
      part('1', 'text/plain', 'File', [{ name: 'Content-Disposition', value: 'attachment' }]),
      part('2', 'text/html', '<p>Named</p>', [], 'page.html'),
      part('3', 'text/plain', 'Inline', [{ name: 'Content-Disposition', value: 'inline; filename="a.txt"' }], 'a.txt')
    ]
  })
  expect(message.text).toBe('Body\nInline')
  expect(message.attachments.map((file) => [file.id, file.filename])).toEqual([
    ['1', 'attachment'],
    ['2', 'page.html']
  ])
})
it('shows the best alternative of multipart/alternative and concatenates mixed and related parts', () => {
  const alternative = decode({
    mimeType: 'multipart/alternative',
    parts: [
      part('0', 'text/plain', 'Plain'),
      part('1', 'text/html', '<p>Simple</p>'),
      {
        partId: '2',
        mimeType: 'multipart/related',
        parts: [part('2.0', 'text/html', '<p>Rich</p>'), { ...image, partId: '2.1' }]
      }
    ]
  })
  expect(alternative.html).toBe('<p>Rich</p>')
  expect(alternative.text).toBe('Plain')
  // Apple Mail writes an image between two HTML parts; every part shows, in order.
  const apple = decode({
    mimeType: 'multipart/alternative',
    parts: [
      part('0', 'text/plain', 'Before\nAfter'),
      {
        partId: '1',
        mimeType: 'multipart/mixed',
        parts: [part('1.0', 'text/html', '<p>Before</p>'), { ...image, partId: '1.1' }, part('1.2', 'text/html', '<p>After</p>')]
      }
    ]
  })
  expect(apple.html).toBe('<p>Before</p>\n<p>After</p>')
  // HTML wins even when plain text comes last.
  expect(decode({ mimeType: 'multipart/alternative', parts: [part('0', 'text/html', '<b>x</b>'), part('1', 'text/plain', 'x')] }).html).toBe('<b>x</b>')
})
it('decodes HTML by the charset its meta names when the part declares none', () => {
  const turkish = Buffer.from([0x3c, 0x6d, 0x65, 0x74, 0x61, 0x20, 0x63, 0x68, 0x61, 0x72, 0x73, 0x65, 0x74, 0x3d, 0x22, 0x77, 0x69, 0x6e, 0x64, 0x6f, 0x77, 0x73, 0x2d, 0x31, 0x32, 0x35, 0x34, 0x22, 0x3e, 0xde, 0xf0])
  expect(decode(part('0', 'text/html', turkish)).html).toBe('<meta charset="windows-1254">Şğ')
  const declared = Buffer.concat([Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-9">'), Buffer.from('ş', 'utf8')])
  expect(decode(part('0', 'text/html', declared, [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }])).html).toContain('ş')
  // No charset anywhere and bytes that aren't UTF-8: Windows-1252, as legacy senders write.
  expect(decode(part('0', 'text/plain', Buffer.from([0x63, 0x61, 0x66, 0xe9]))).text).toBe('café')
})
it('scopes Content-IDs to each forwarded message and shows it with its headers', () => {
  const message = decode({
    mimeType: 'multipart/mixed',
    parts: [
      part('0', 'text/plain', 'See below'),
      { ...image, partId: '1', headers: [{ name: 'Content-ID', value: '<image001.png@01D>' }] },
      {
        partId: '2',
        mimeType: 'message/rfc822',
        filename: '',
        headers: [{ name: 'Content-Type', value: 'message/rfc822' }],
        body: { attachmentId: 'eml', size: 900 },
        parts: [
          {
            partId: '2.0',
            mimeType: 'multipart/related',
            headers: [
              { name: 'From', value: '=?UTF-8?B?QXnFn2U=?= <ayse@example.invalid>' },
              { name: 'To', value: 'owner@example.invalid' },
              { name: 'Subject', value: 'Plan' },
              { name: 'Date', value: 'Mon, 19 Oct 2026 10:00:00 +0300' }
            ],
            parts: [
              part('2.0.0', 'text/html', '<p>Inner</p><img src="cid:image001.png@01D">'),
              { ...image, partId: '2.0.1', headers: [{ name: 'Content-ID', value: '<image001.png@01D>' }] }
            ]
          }
        ]
      }
    ]
  })
  expect(message.text).toBe('See below')
  expect(message.attachments.map((file) => [file.id, file.filename, file.contentId])).toEqual([
    ['1', 'image.png', 'image001.png@01D'],
    ['2', 'Forwarded message.eml', null],
    ['2.0.1', 'image.png', 'image001.png@01D']
  ])
  expect(message.forwarded).toEqual([
    {
      from: 'Ayşe <ayse@example.invalid>',
      to: 'owner@example.invalid',
      date: 'Mon, 19 Oct 2026 10:00:00 +0300',
      subject: 'Plan',
      text: '',
      html: '<p>Inner</p><img src="cid:image001.png@01D">',
      attachments: ['2.0.1']
    }
  ])
})
it('reads a calendar invite without listing the calendar alternative as a file', () => {
  const ics = 'BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nSUMMARY:Review\r\nDTSTART:20261030T110000Z\r\nDTEND:20261030T120000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'
  const message = decode({
    mimeType: 'multipart/mixed',
    parts: [
      {
        partId: '0',
        mimeType: 'multipart/alternative',
        parts: [part('0.0', 'text/plain', 'Invite'), part('0.1', 'text/html', '<p>Invite</p>'), part('0.2', 'text/calendar', ics, [{ name: 'Content-Type', value: 'text/calendar; charset=UTF-8; method=REQUEST' }])]
      },
      { partId: '1', mimeType: 'application/ics', filename: 'invite.ics', headers: [{ name: 'Content-Disposition', value: 'attachment; filename="invite.ics"' }], body: { attachmentId: 'ics', size: ics.length } }
    ]
  })
  expect(message.html).toBe('<p>Invite</p>')
  expect(message.invite).toMatchObject({ summary: 'Review', start: { at: Date.UTC(2026, 9, 30, 11) }, end: { at: Date.UTC(2026, 9, 30, 12) }, ics })
  expect(message.attachments.map((file) => file.filename)).toEqual(['invite.ics'])
})
it('reads a calendar it cannot represent as no invite, keeping the calendar to download', () => {
  // An all-day event whose DURATION overflows a Date threw a RangeError out of the decoder,
  // which sync took for an account-wide failure.
  const ics = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Forever\r\nDTSTART;VALUE=DATE:20261029\r\nDURATION:P999999999D\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'
  const message = decode({
    mimeType: 'multipart/alternative',
    parts: [part('0', 'text/plain', 'Invite'), part('1', 'text/calendar', ics, [{ name: 'Content-Type', value: 'text/calendar; method=REQUEST' }])]
  })
  expect([message.text, message.invite]).toEqual(['Invite', undefined])
  expect(message.attachments.map((file) => [file.id, file.filename, file.available])).toEqual([['1', 'invite.ics', true]])
})
it('gives a forwarded message its own invite card and lists every attached calendar, named or not', () => {
  const ics = (summary: string) =>
    `BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nSUMMARY:${summary}\r\nDTSTART:20261030T110000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`
  const message = decode({
    mimeType: 'multipart/mixed',
    parts: [
      part('0', 'text/plain', 'See below'),
      // Attached without a name: Gmail gives its bytes and no file name or attachment id.
      part('1', 'application/ics', ics('Own'), [{ name: 'Content-Disposition', value: 'attachment' }]),
      {
        partId: '2',
        mimeType: 'message/rfc822',
        filename: '',
        headers: [{ name: 'Content-Type', value: 'message/rfc822' }],
        body: { size: 900 },
        parts: [
          {
            partId: '2.0',
            mimeType: 'multipart/alternative',
            headers: [
              { name: 'From', value: 'Deniz <deniz@example.invalid>' },
              { name: 'Subject', value: 'Review' }
            ],
            parts: [part('2.0.0', 'text/plain', 'Inner'), part('2.0.1', 'text/calendar', ics('Inner review'))]
          }
        ]
      }
    ]
  })
  expect(message.invite?.summary).toBe('Own')
  expect(message.forwarded?.[0]).toMatchObject({ text: 'Inner', invite: { summary: 'Inner review', ics: ics('Inner review') } })
  // The attached calendar stays a file beside its card; the forwarded alternative is its card.
  expect(message.attachments.map((file) => [file.id, file.filename, file.contentDisposition, file.available])).toEqual([
    ['1', 'invite.ics', 'attachment', true]
  ])
})
it('keeps an unnamed forwarded message past the 50 shown a file to download', () => {
  // As hydration leaves an attached message it read: its bytes, and the parts read from them.
  const attached = (index: number) => ({
    partId: String(index),
    mimeType: 'message/rfc822',
    filename: '',
    headers: [{ name: 'Content-Type', value: 'message/rfc822' }],
    body: data(`Subject: Forward ${index}\r\n\r\nInner ${index}`),
    parts: [{ ...part(`${index}.0`, 'text/plain', `Inner ${index}`), headers: [{ name: 'Subject', value: `Forward ${index}` }] }]
  })
  const message = decode({ mimeType: 'multipart/mixed', parts: Array.from({ length: 51 }, (_, index) => attached(index)) })
  expect(message.forwarded).toHaveLength(50)
  expect(message.forwarded?.at(-1)).toMatchObject({ subject: 'Forward 49', text: 'Inner 49' })
  expect(message.attachments.map((file) => [file.id, file.filename, file.available])).toEqual([['50', 'Forwarded message.eml', true]])
})
it('turns anything the decoder throws unexpectedly into an unreadable conversation', async () => {
  vi.resetModules()
  vi.doMock('../src/main/mail/calendar', () => ({
    parseInvite: () => {
      throw new RangeError('Invalid time value')
    }
  }))
  try {
    const { decodeThread: decodeWith } = await import('../src/main/mail/gmail')
    const { AppError } = await import('../src/main/errors')
    const ics = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20261030T110000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'
    let thrown: unknown
    try {
      decodeWith({
        id: 'thread',
        messages: [{ id: 'message', threadId: 'thread', internalDate: '1', payload: part('0', 'text/calendar', ics) }]
      })
    } catch (error) {
      thrown = error
    }
    // Sync skips an `invalid` conversation and carries on with the account's other mail.
    expect(thrown).toBeInstanceOf(AppError)
    expect((thrown as InstanceType<typeof AppError>).code).toBe('invalid')
  } finally {
    vi.doUnmock('../src/main/mail/calendar')
    vi.resetModules()
  }
})
it('says encrypted mail is encrypted and keeps signatures out of the files', () => {
  const pgp = decode({
    mimeType: 'multipart/encrypted',
    parts: [
      part('0', 'application/pgp-encrypted', 'Version: 1'),
      { partId: '1', mimeType: 'application/octet-stream', filename: 'encrypted.asc', body: { attachmentId: 'asc', size: 400 } }
    ]
  })
  expect(pgp.notice).toBe('encrypted')
  expect(pgp.attachments.map((file) => file.filename)).toEqual(['encrypted.asc'])
  const smime = decode({
    partId: '',
    mimeType: 'application/pkcs7-mime',
    filename: 'smime.p7m',
    headers: [{ name: 'Content-Type', value: 'application/pkcs7-mime; smime-type=enveloped-data; name=smime.p7m' }],
    body: { attachmentId: 'p7m', size: 4000 }
  })
  expect(smime.notice).toBe('encrypted')
  expect(smime.attachments.map((file) => file.filename)).toEqual(['smime.p7m'])
  for (const signature of ['application/pkcs7-signature', 'application/pgp-signature']) {
    const signed = decode({
      mimeType: 'multipart/signed',
      parts: [part('0', 'text/plain', 'Signed body'), { partId: '1', mimeType: signature, filename: 'smime.p7s', body: { attachmentId: 'sig', size: 300 } }]
    })
    expect([signed.text, signed.attachments, signed.notice]).toEqual(['Signed body', [], undefined])
  }
})
it('says a body over the size limit is too large and shows what it can', () => {
  const message = decodeThread(
    {
      id: 'thread',
      messages: [
        {
          id: 'message',
          threadId: 'thread',
          internalDate: '1',
          payload: {
            mimeType: 'multipart/alternative',
            parts: [part('0', 'text/plain', 'Plain'), { partId: '1', mimeType: 'text/html', body: { attachmentId: 'big', size: 6000000 } }]
          }
        }
      ]
    },
    new Set(['message/1'])
  ).messages[0]!
  expect([message.notice, message.text, message.html, message.attachments]).toEqual(['tooLarge', 'Plain', '', []])
})
it('keeps a part\'s Content-Location for bodies that name images by it', () => {
  const message = decode({
    mimeType: 'multipart/related',
    parts: [
      part('0', 'text/html', '<img src="http://example.invalid/logo.png">'),
      { partId: '1', mimeType: 'image/png', headers: [{ name: 'Content-Location', value: 'http://example.invalid/logo.png' }], body: { attachmentId: 'logo', size: 10 } }
    ]
  })
  expect(message.attachments[0]).toMatchObject({ id: '1', contentLocation: 'http://example.invalid/logo.png' })
})

it('keeps the charset a file part declares, so a Turkish CSV reaches AI in its own encoding', async () => {
  const { attachmentForAi } = await import('../src/main/ai/tools')
  const csv = {
    partId: '3',
    mimeType: 'text/csv',
    filename: 'cari.csv',
    headers: [
      { name: 'Content-Type', value: 'text/csv; charset="Windows-1254"; name=cari.csv' },
      { name: 'Content-Disposition', value: 'attachment; filename=cari.csv' }
    ],
    body: { attachmentId: 'csv-resource', size: 7 }
  }
  const message = decodeThread(body([text, csv])).messages[0]!
  const part = message.attachments.find((value) => value.filename === 'cari.csv')!
  expect(part.charset).toBe('windows-1254')
  // "Şişli,Ağrı" as a Windows-1254 export writes it, with no byte-order mark.
  const bytes = Buffer.from([0xde, 0x69, 0xfe, 0x6c, 0x69, 0x2c, 0x41, 0xf0, 0x72, 0xfd])
  expect(attachmentForAi(part, bytes, { image: true, pdf: true })).toEqual({ text: 'Şişli,Ağrı', partial: false })
  // Cached by an earlier build, with no charset kept, it reads in this computer's code page: Turkish
  // on a Turkish computer, Western elsewhere.
  expect(attachmentForAi({ ...part, charset: undefined }, bytes, { image: true, pdf: true, legacy: 'windows-1254' })).toEqual({ text: 'Şişli,Ağrı', partial: false })
  expect(attachmentForAi({ ...part, charset: undefined }, Buffer.from([0x43, 0x61, 0x66, 0xe9]), { image: true, pdf: true })).toEqual({ text: 'Café', partial: false })
})
it('refuses a part tree nested past 64 levels as one unreadable conversation, never a stack overflow', () => {
  const nested = (depth: number) => {
    let part: Record<string, unknown> = text
    for (let level = 0; level < depth; level++) part = { mimeType: 'multipart/mixed', parts: [part] }
    return body([part])
  }
  expect(decodeThread(nested(40)).messages[0]!.text).toBe('Türkçe leaf body')
  for (const depth of [70, 600, 5000]) {
    const error = (() => {
      try {
        decodeThread(nested(depth))
      } catch (error) {
        return error
      }
    })()
    // AppError('invalid'), which sync skips as this conversation's alone.
    expect(error).not.toBeInstanceOf(RangeError)
    expect(error).toMatchObject({ code: 'invalid', message: 'Google returned a message nested too deeply to read.' })
  }
})
it('keeps a conversation whose part names an over-long Content-ID, filename or type', () => {
  const long = 'x'.repeat(1100)
  const message = decodeThread(
    body([
      text,
      { ...image, partId: 'a', headers: [{ name: 'Content-ID', value: `<${long}>` }] },
      { ...image, partId: 'b', headers: [{ name: 'Content-ID', value: `<${long}>` }] },
      { ...image, partId: 'c', headers: [], filename: `${long}.png` },
      { ...image, partId: 'd', headers: [], mimeType: `image/${long}` },
      { ...image, partId: 'e', headers: [], mimeType: 'image png' },
      { ...image, partId: 'f', headers: [{ name: 'Content-ID', value: `<${'y'.repeat(1000)}>` }] }
    ])
  ).messages[0]!
  expect(message.text).toBe('Türkçe leaf body')
  expect(message.attachments.map(({ id, filename, mimeType, contentId }) => [id, filename.length, mimeType, contentId])).toEqual([
    ['a', 9, 'image/png', null],
    ['b', 9, 'image/png', null],
    ['c', 1024, 'image/png', null],
    ['d', 9, 'application/octet-stream', null],
    ['e', 9, 'application/octet-stream', null],
    ['f', 9, 'image/png', 'y'.repeat(1000)]
  ])
})
