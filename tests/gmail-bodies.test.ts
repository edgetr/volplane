// @vitest-environment node
// Supplemental: synthetic Gmail FULL responses for the reads the owner's cache showed failing
// (a body over 5 MB, repeated Content-IDs). No real mail.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
let Gmail: typeof import('../src/main/mail/gmail').Gmail
beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers()
  ;({ Gmail } = await import('../src/main/mail/gmail'))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
const encoded = (value: string | Buffer) => Buffer.from(value).toString('base64url')
const respond = (routes: Record<string, unknown>) => {
  const seen: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL) => {
      const path = url.pathname.replace('/gmail/v1/users/me/', '')
      seen.push(path)
      return new Response(JSON.stringify(routes[path]))
    })
  )
  return seen
}
const run = async <T,>(task: Promise<T>) => {
  const settled = task.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  )
  await vi.advanceTimersByTimeAsync(10000)
  return settled
}

for (const observe of [false, true])
  it(`downloads independent body parts together before ${observe ? 'observing' : 'opening'} a conversation`, async () => {
    const waiting: (() => void)[] = []
    let active = 0, peak = 0
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: URL) => {
      if (url.pathname.includes('/threads/'))
        return new Response(JSON.stringify({
          id: 'parallel', historyId: '123',
          messages: Array.from({ length: 3 }, (_, index) => ({
            id: `m${index}`, threadId: 'parallel', internalDate: String(index + 1),
            payload: { mimeType: 'multipart/alternative', parts: ['plain', 'html'].map((type) => ({
              partId: type, mimeType: `text/${type}`, body: { attachmentId: type, size: 20 }
            })) }
          }))
        }))
      seen.push(url.pathname)
      peak = Math.max(peak, ++active)
      await new Promise<void>((resolve) => waiting.push(resolve))
      active--
      const html = url.pathname.endsWith('/html')
      const text = html ? '<p>Whole</p>' : 'Whole'
      return new Response(JSON.stringify({ data: encoded(text), size: text.length }))
    }))
    const gmail = new Gmail(async () => 'token', new AbortController().signal, 'parallel')
    const task = observe ? gmail.observeThread('parallel') : gmail.thread('parallel')
    await vi.advanceTimersByTimeAsync(0)
    // A slow plain part must not hold every other message's HTML behind it.
    expect(seen).toHaveLength(4)
    expect(peak).toBe(4)
    waiting.splice(0).reverse().forEach((resolve) => resolve())
    await vi.advanceTimersByTimeAsync(0)
    expect(seen).toHaveLength(6)
    waiting.splice(0).forEach((resolve) => resolve())
    const result = await task
    const thread = 'thread' in result ? result.thread : result
    expect(thread.messages.map((message) => [message.id, message.text, message.html])).toEqual(
      [0, 1, 2].map((index) => [`m${index}`, 'Whole', '<p>Whole</p>'])
    )
    expect(peak).toBe(4)
  })

it('keeps a conversation whose body is over 5 MB, downloading nothing it would drop', async () => {
  const seen = respond({
    'threads/thread': {
      id: 'thread',
      messages: [
        {
          id: 'big',
          threadId: 'thread',
          internalDate: '2',
          payload: {
            partId: '',
            mimeType: 'multipart/alternative',
            parts: [
              { partId: '0', mimeType: 'text/plain', body: { data: encoded('Short plain'), size: 11 } },
              { partId: '1', mimeType: 'text/html', body: { attachmentId: 'huge', size: 6000000 } }
            ]
          }
        },
        {
          id: 'other',
          threadId: 'thread',
          internalDate: '1',
          payload: { partId: '', mimeType: 'text/plain', body: { data: encoded('Fine'), size: 4 } }
        }
      ]
    }
  })
  const result = await run(new Gmail(async () => 'token', new AbortController().signal, 'a').thread('thread'))
  expect('value' in result).toBe(true)
  const thread = (result as { value: import('../src/shared/contracts').Thread }).value
  expect(thread.messages.map((message) => [message.id, message.notice, message.text])).toEqual([
    ['other', undefined, 'Fine'],
    ['big', 'tooLarge', 'Short plain']
  ])
  expect(seen).toEqual(['threads/thread'])
})

it('downloads a file whose repeated Content-ID was dropped, as the conversation lists it', async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const image = (partId: string) => ({
    partId,
    mimeType: 'image/png',
    filename: 'logo.png',
    headers: [{ name: 'Content-ID', value: '<logo>' }],
    body: { data: encoded(png), size: png.length }
  })
  const message = {
    id: 'message',
    threadId: 'thread',
    internalDate: '1',
    payload: {
      partId: '',
      mimeType: 'multipart/related',
      parts: [
        { partId: '0', mimeType: 'text/html', body: { data: encoded('<img src="cid:logo">'), size: 20 } },
        image('1'),
        image('2')
      ]
    }
  }
  respond({ 'threads/thread': { id: 'thread', messages: [message] }, 'messages/message': message })
  const gmail = new Gmail(async () => 'token', new AbortController().signal, 'b')
  const read = await run(gmail.thread('thread'))
  const files = (read as { value: import('../src/shared/contracts').Thread }).value.messages[0]!.attachments
  expect(files.map((file) => file.contentId)).toEqual(['logo', null])
  const bytes = await run(gmail.attachment('thread', 'message', files[1]!))
  expect((bytes as { value: Buffer }).value.equals(png)).toBe(true)
})

it('downloads a body part Gmail leaves out of FULL even when it carries a Content-ID', async () => {
  const html = '<p>Notion page</p>'
  const seen = respond({
    'threads/thread': {
      id: 'thread',
      messages: [
        {
          id: 'notion',
          threadId: 'thread',
          internalDate: '1',
          payload: {
            partId: '',
            mimeType: 'multipart/alternative',
            parts: [
              {
                partId: '0',
                mimeType: 'TEXT/HTML',
                headers: [{ name: 'Content-ID', value: '<text/html.1@mail.notion.so>' }],
                body: { attachmentId: 'body', size: html.length }
              }
            ]
          }
        }
      ]
    },
    'messages/notion/attachments/body': { data: encoded(html), size: html.length }
  })
  const result = await run(new Gmail(async () => 'token', new AbortController().signal, 'c').thread('thread'))
  const message = (result as { value: import('../src/shared/contracts').Thread }).value.messages[0]!
  expect([message.html, message.attachments]).toEqual([html, []])
  expect(seen).toEqual(['threads/thread', 'messages/notion/attachments/body'])
})

// Supplemental: a forwarded message Gmail leaves unexpanded (a base64 message/rfc822 part, as
// Outlook's "attach as item" sends it), carried as an attachment resource or inline bytes.
const eml = (inner = '<p>Inner</p><img src="cid:logo@x">') =>
  Buffer.from(
    [
      'From: =?UTF-8?B?QXnFn2U=?= <ayse@example.invalid>',
      'To: owner@example.invalid',
      'Subject: =?UTF-8?Q?Pl=C3=A2n?=',
      'Date: Mon, 19 Oct 2026 10:00:00 +0300',
      'MIME-Version: 1.0',
      'Content-Type: multipart/related; boundary="b"',
      '',
      '--b',
      'Content-Type: text/html; charset=utf-8',
      '',
      inner,
      '--b',
      'Content-Type: image/png',
      'Content-Transfer-Encoding: base64',
      'Content-ID: <logo@x>',
      '',
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64'),
      '--b--',
      ''
    ].join('\r\n')
  )
const forwarding = (id: string, body: Record<string, unknown>) => ({
  id,
  threadId: 'thread',
  internalDate: '1',
  payload: {
    partId: '',
    mimeType: 'multipart/mixed',
    parts: [
      { partId: '0', mimeType: 'text/plain', body: { data: encoded('See below'), size: 9 } },
      {
        partId: '1',
        mimeType: 'message/rfc822',
        filename: 'Plan.eml',
        headers: [
          { name: 'Content-Type', value: 'message/rfc822' },
          { name: 'Content-Transfer-Encoding', value: 'base64' },
          { name: 'Content-Disposition', value: 'attachment; filename="Plan.eml"' }
        ],
        body
      }
    ]
  }
})

it('shows a forwarded .eml Gmail left unexpanded inline, and downloads the files inside it', async () => {
  const bytes = eml()
  const message = forwarding('fwd', { attachmentId: 'eml', size: bytes.length })
  const seen = respond({
    'threads/thread': { id: 'thread', messages: [message] },
    'messages/fwd': message,
    'messages/fwd/attachments/eml': { data: encoded(bytes), size: bytes.length }
  })
  const gmail = new Gmail(async () => 'token', new AbortController().signal, 'd')
  const read = await run(gmail.thread('thread'))
  const shown = (read as { value: import('../src/shared/contracts').Thread }).value.messages[0]!
  expect(shown.text).toBe('See below')
  expect(shown.notice).toBeUndefined()
  expect(shown.forwarded).toEqual([
    {
      from: 'Ayşe <ayse@example.invalid>',
      to: 'owner@example.invalid',
      date: 'Mon, 19 Oct 2026 10:00:00 +0300',
      subject: 'Plân',
      text: '',
      html: '<p>Inner</p><img src="cid:logo@x">',
      attachments: ['1.0.1']
    }
  ])
  // The .eml stays a file; the image inside it resolves the forwarded body's cid: reference.
  expect(shown.attachments.map((file) => [file.id, file.filename, file.contentId, file.contentDisposition, file.available])).toEqual([
    ['1', 'Plan.eml', null, 'attachment', true],
    ['1.0.1', 'attachment', 'logo@x', null, true]
  ])
  expect(seen).toEqual(['threads/thread', 'messages/fwd/attachments/eml'])
  // Downloading the image reads the attached message again, as the conversation read it.
  const image = await run(gmail.attachment('thread', 'fwd', shown.attachments[1]!))
  expect((image as { value: Buffer }).value.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true)
  const file = await run(gmail.attachment('thread', 'fwd', shown.attachments[0]!))
  expect((file as { value: Buffer }).value.equals(bytes)).toBe(true)
})

it('reads a small unexpanded .eml from its inline bytes, and keeps one over the limit a file', async () => {
  const bytes = eml('<p>Small</p>')
  const small = forwarding('small', { data: encoded(bytes), size: bytes.length })
  const large = forwarding('large', { attachmentId: 'huge', size: 6000000 })
  const seen = respond({ 'threads/thread': { id: 'thread', messages: [small, large] } })
  const read = await run(new Gmail(async () => 'token', new AbortController().signal, 'e').thread('thread'))
  const [first, second] = (read as { value: import('../src/shared/contracts').Thread }).value.messages
  expect(first!.forwarded?.[0]?.html).toBe('<p>Small</p>')
  // Too large to read: no forwarded body, the file to download, and the message says so.
  expect([second!.forwarded, second!.notice, second!.attachments.map((file) => file.filename)]).toEqual([
    undefined,
    'tooLarge',
    ['Plan.eml']
  ])
  expect(seen).toEqual(['threads/thread'])
})

// Supplemental: an Outlook-style forward whose attached message keeps its MIME structure: two HTML
// alternatives (the last is preferred), a named text file without Content-Disposition, an RFC 2231
// file name and quoted-printable text.
const structured = () =>
  Buffer.from(
    [
      'From: Ada <ada@example.invalid>',
      'To: owner@example.invalid',
      'Subject: Structured',
      'Date: Tue, 20 Oct 2026 09:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="outer"',
      '',
      'Preamble the reader never shows.',
      '--outer',
      'Content-Type: multipart/alternative;',
      '\tboundary="alt"',
      '',
      '--alt',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Pl=C3=A2n in plain text, one soft=',
      ' break.',
      '--alt',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>First HTML</p>',
      '--alt',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Preferred HTML</p>',
      '--alt--',
      '',
      '--outer',
      'Content-Type: text/plain; name="notes.txt"',
      '',
      'Line one',
      'Line two',
      '--outer',
      "Content-Type: application/pdf",
      "Content-Disposition: attachment; filename*=utf-8''Pl%C3%A2n.pdf",
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('%PDF-1.7 bytes').toString('base64'),
      '--outer--',
      'Epilogue.'
    ].join('\r\n')
  )

it('reads an unexpanded .eml with its MIME structure, as Gmail’s own parts are read', async () => {
  const bytes = structured()
  const message = forwarding('tree', { attachmentId: 'eml', size: bytes.length })
  respond({
    'threads/thread': { id: 'thread', messages: [message] },
    'messages/tree': message,
    'messages/tree/attachments/eml': { data: encoded(bytes), size: bytes.length }
  })
  const gmail = new Gmail(async () => 'token', new AbortController().signal, 'f')
  const read = await run(gmail.thread('thread'))
  const shown = (read as { value: import('../src/shared/contracts').Thread }).value.messages[0]!
  // Only the preferred alternative of each kind, never every alternative joined together.
  expect(shown.forwarded?.[0]).toMatchObject({
    from: 'Ada <ada@example.invalid>',
    subject: 'Structured',
    html: '<p>Preferred HTML</p>',
    text: 'Plân in plain text, one soft break.'
  })
  // The named text part is a file with its own card, not body text; the PDF keeps its RFC 2231 name.
  expect(shown.attachments.map((file) => [file.id, file.filename, file.mimeType, file.size, file.contentDisposition])).toEqual([
    ['1', 'Plan.eml', 'message/rfc822', bytes.length, 'attachment'],
    ['1.0.1', 'notes.txt', 'text/plain', 18, null],
    ['1.0.2', 'Plân.pdf', 'application/pdf', 14, 'attachment']
  ])
  expect(shown.forwarded?.[0]?.attachments).toEqual(['1.0.1', '1.0.2'])
  // Downloads give each file's own bytes, read from the attached message the same way.
  const notes = await run(gmail.attachment('thread', 'tree', shown.attachments[1]!))
  expect((notes as { value: Buffer }).value.toString()).toBe('Line one\r\nLine two')
  const pdf = await run(gmail.attachment('thread', 'tree', shown.attachments[2]!))
  expect((pdf as { value: Buffer }).value.toString()).toBe('%PDF-1.7 bytes')
})

it('reads an attached message’s MIME in bounded time, depth, parts and id length', async () => {
  // Real time: the bound below means nothing on the fake clock.
  vi.useRealTimers()
  const { embeddedParts } = await import('../src/main/mail/mime')
  type Tree = NonNullable<ReturnType<typeof embeddedParts>>
  const all = (part: Tree): Tree[] => [part, ...(part.parts ?? []).flatMap(all)]
  // 200 multiparts nested in one another: 16 levels are read, the rest left out.
  let nested = 'Content-Type: text/plain\r\n\r\nDeepest'
  for (let level = 199; level >= 0; level--)
    nested = `Content-Type: multipart/mixed; boundary="b${level}"\r\n\r\n--b${level}\r\n${nested}\r\n--b${level}--`
  // 40,000 sibling parts in about 5 MB: the first thousand entities are read.
  const wide = `Content-Type: multipart/mixed; boundary="w"\r\n\r\n${'--w\r\nContent-Type: text/plain\r\n\r\nx\r\n'.repeat(40000)}--w--`
  // A boundary the body never closes, over 5 MB of lines that only start like delimiters.
  const unclosed = `Content-Type: multipart/mixed; boundary="u"\r\n\r\n--u\r\n\r\n${'--ux\r\n'.repeat(900000)}`
  for (const [source, check] of [
    [nested, (tree: Tree) => expect(Math.max(...all(tree).map((part) => part.partId.split('.').length))).toBe(18)],
    [wide, (tree: Tree) => expect(all(tree)).toHaveLength(1000)],
    [unclosed, (tree: Tree) => expect(tree.parts).toHaveLength(1)]
  ] as const) {
    const started = performance.now()
    const tree = embeddedParts(Buffer.from(source), '1')!
    expect(performance.now() - started).toBeLessThan(1000)
    check(tree)
  }
  // Ids stay within what an attachment id holds: a part whose id would be longer isn't read.
  const deep = embeddedParts(Buffer.from(nested), `1${'.0'.repeat(55)}`)!
  expect(Math.max(...all(deep).map((part) => part.partId.length))).toBeLessThanOrEqual(128)
  expect(embeddedParts(Buffer.from(nested), `1${'.0'.repeat(64)}`)).toBeNull()
  // Bytes that don't start with a header are no message.
  expect(embeddedParts(Buffer.from('%PDF-1.7\n\nnot mail'), '1')).toBeNull()
})

// Supplemental: an attached message whose files have no names (a PDF that only says it is an
// attachment, an image its body locates by Content-Location, bytes with no type), under a
// Content-Type with RFC 5322 comments.
it('lists an attached message’s unnamed files by type, and downloads their exact bytes', async () => {
  const binary = Buffer.from(Array.from({ length: 256 }, (_, at) => at))
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), binary])
  const bytes = Buffer.from(
    [
      'From: Ada <ada@example.invalid>',
      'Subject: Unnamed',
      'Content-Type: multipart/mixed (outer (nested) comment); boundary="m" (after)',
      '',
      '--m',
      'Content-Type: multipart/related; boundary=r',
      '',
      '--r',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Logo</p><img src="http://example.invalid/logo.png">',
      '--r',
      'Content-Type: image/png',
      'Content-Location: http://example.invalid/logo.png',
      'Content-Transfer-Encoding: base64',
      '',
      png.toString('base64'),
      '--r--',
      '--m',
      'Content-Type: application/pdf',
      'Content-Disposition: attachment (no name)',
      'Content-Transfer-Encoding: base64',
      '',
      binary.toString('base64'),
      '--m',
      'Content-Type: application/octet-stream',
      'Content-Transfer-Encoding: base64',
      '',
      binary.subarray(0, 16).toString('base64'),
      '--m',
      'Content-Type: application/zip',
      'Content-Disposition: attachment',
      '',
      '--m',
      'Content-Type: message/rfc822',
      '',
      '%PDF bytes that are no message',
      '--m--'
    ].join('\r\n'),
    'latin1'
  )
  const message = forwarding('unnamed', { attachmentId: 'eml', size: bytes.length })
  respond({
    'threads/thread': { id: 'thread', messages: [message] },
    'messages/unnamed': message,
    'messages/unnamed/attachments/eml': { data: encoded(bytes), size: bytes.length }
  })
  const gmail = new Gmail(async () => 'token', new AbortController().signal, 'g')
  const read = await run(gmail.thread('thread'))
  const shown = (read as { value: import('../src/shared/contracts').Thread }).value.messages[0]!
  expect(shown.forwarded?.[0]?.html).toBe('<p>Logo</p><img src="http://example.invalid/logo.png">')
  expect(
    shown.attachments.map((file) => [file.id, file.filename, file.mimeType, file.size, file.contentLocation ?? null, file.contentDisposition, file.available])
  ).toEqual([
    ['1', 'Plan.eml', 'message/rfc822', bytes.length, null, 'attachment', true],
    ['1.0.0.1', 'attachment.png', 'image/png', png.length, 'http://example.invalid/logo.png', null, true],
    ['1.0.1', 'attachment.pdf', 'application/pdf', 256, null, 'attachment', true],
    ['1.0.2', 'attachment.bin', 'application/octet-stream', 16, null, null, true],
    // An empty file the sender attached is listed, with nothing to download.
    ['1.0.3', 'attachment.zip', 'application/zip', 0, null, 'attachment', false],
    // An attached message whose bytes aren't one stays a file.
    ['1.0.4', 'Forwarded message.eml', 'message/rfc822', 30, null, null, true]
  ])
  expect(shown.forwarded?.[0]?.attachments).toEqual(['1.0.0.1', '1.0.1', '1.0.2', '1.0.3', '1.0.4'])
  const notMail = Buffer.from('%PDF bytes that are no message')
  for (const [index, expected] of [[1, png], [2, binary], [3, binary.subarray(0, 16)], [5, notMail]] as const) {
    const downloaded = await run(gmail.attachment('thread', 'unnamed', shown.attachments[index]!))
    expect((downloaded as { value: Buffer }).value.equals(expected)).toBe(true)
  }
})

// Supplemental: an attached message whose boundary and charset carry RFC 5322 comments right after
// their values, as RFC 2045 allows in structured fields.
it('reads an attached message whose boundary and charset have comments beside them', async () => {
  const bytes = Buffer.from(
    [
      'From: Ada <ada@example.invalid>',
      'Subject: Commented',
      'Content-Type: multipart/mixed; boundary=b(comment)',
      '',
      '--b',
      'Content-Type: text/html; charset=iso-8859-9(Turkish)',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      '<p>Ki=FEi</p>',
      '--b',
      'Content-Type: application/pdf',
      'Content-Disposition: attachment; filename=report(1).pdf',
      '',
      '%PDF',
      '--b--'
    ].join('\r\n'),
    'latin1'
  )
  const message = forwarding('commented', { attachmentId: 'eml', size: bytes.length })
  respond({
    'threads/thread': { id: 'thread', messages: [message] },
    'messages/commented/attachments/eml': { data: encoded(bytes), size: bytes.length }
  })
  const read = await run(new Gmail(async () => 'token', new AbortController().signal, 'i').thread('thread'))
  const shown = (read as { value: import('../src/shared/contracts').Thread }).value.messages[0]!
  expect(shown.forwarded?.[0]).toMatchObject({ subject: 'Commented', html: '<p>Kişi</p>', attachments: ['1.0.1'] })
  expect(shown.attachments.map((file) => [file.id, file.filename])).toEqual([
    ['1', 'Plan.eml'],
    ['1.0.1', 'report(1).pdf']
  ])
})

// Supplemental: attached messages holding invites. Each forwarded message's own calendar gives its
// own card; a calendar the sender attached without a name stays a file, as does one no card can
// stand for.
it('shows a forwarded invite as its own card and keeps every calendar no card stands for downloadable', async () => {
  const ics = (summary: string, extra = 'DTSTART:20261030T110000Z') =>
    `BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nSUMMARY:${summary}\r\n${extra}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`
  const eml = (subject: string, body: string[]) =>
    Buffer.from(
      [`From: Deniz <deniz@example.invalid>`, `Subject: ${subject}`, 'Content-Type: multipart/mixed; boundary=m', '', ...body, '--m--'].join('\r\n')
    )
  // An invite's alternative, and the same event attached as an unnamed application/ics.
  const alternative = eml('Review', [
    '--m',
    'Content-Type: multipart/alternative; boundary=a',
    '',
    '--a',
    'Content-Type: text/plain',
    '',
    'Invite',
    '--a',
    'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
    '',
    ics('Review').slice(0, -2),
    '--a--',
    '--m',
    'Content-Type: application/ics',
    'Content-Disposition: attachment',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(ics('Review')).toString('base64'),
    ''
  ])
  // Only an unnamed text/calendar the sender attached.
  const attached = eml('Standup', [
    '--m',
    'Content-Type: text/plain',
    '',
    'See the invite',
    '--m',
    'Content-Type: text/calendar; method=REQUEST',
    'Content-Disposition: attachment',
    '',
    ics('Standup').slice(0, -2),
    ''
  ])
  // A calendar alternative that can't be read (its duration ends past what a date holds).
  const unreadable = eml('Forever', [
    '--m',
    'Content-Type: multipart/alternative; boundary=a',
    '',
    '--a',
    'Content-Type: text/plain',
    '',
    'Invite',
    '--a',
    'Content-Type: text/calendar; method=REQUEST',
    '',
    ics('Forever', 'DTSTART;VALUE=DATE:20261029\r\nDURATION:P999999999D').slice(0, -2),
    '--a--',
    ''
  ])
  const messages = [
    forwarding('alternative', { data: encoded(alternative), size: alternative.length }),
    forwarding('attached', { data: encoded(attached), size: attached.length }),
    forwarding('unreadable', { data: encoded(unreadable), size: unreadable.length })
  ]
  respond({
    'threads/thread': { id: 'thread', messages },
    ...Object.fromEntries(messages.map((message) => [`messages/${message.id}`, message]))
  })
  const gmail = new Gmail(async () => 'token', new AbortController().signal, 'j')
  const read = await run(gmail.thread('thread'))
  const [first, second, third] = (read as { value: import('../src/shared/contracts').Thread }).value.messages
  const files = (message: typeof first) =>
    message!.attachments.map((file) => [file.id, file.filename, file.mimeType, file.contentDisposition])
  // The outer messages have no invites of their own.
  expect([first!.invite, second!.invite, third!.invite]).toEqual([undefined, undefined, undefined])
  expect(first!.forwarded?.[0]).toMatchObject({ text: 'Invite', invite: { summary: 'Review' }, attachments: ['1.0.1'] })
  expect(files(first)).toEqual([
    ['1', 'Plan.eml', 'message/rfc822', 'attachment'],
    ['1.0.1', 'invite.ics', 'application/ics', 'attachment']
  ])
  expect(second!.forwarded?.[0]).toMatchObject({ text: 'See the invite', invite: { summary: 'Standup' }, attachments: ['1.0.1'] })
  expect(files(second)).toEqual([
    ['1', 'Plan.eml', 'message/rfc822', 'attachment'],
    ['1.0.1', 'invite.ics', 'text/calendar', 'attachment']
  ])
  expect(third!.forwarded?.[0]?.invite).toBeUndefined()
  expect(files(third)).toEqual([
    ['1', 'Plan.eml', 'message/rfc822', 'attachment'],
    ['1.0.0.1', 'invite.ics', 'text/calendar', null]
  ])
  // Each downloads with its exact bytes, read from the attached message again.
  for (const [message, expected] of [[first!, ics('Review')], [second!, ics('Standup')]] as const) {
    const downloaded = await run(gmail.attachment('thread', message.id, message.attachments[1]!))
    expect((downloaded as { value: Buffer }).value.toString()).toBe(expected)
  }
})

it('reads a Gmail part’s disposition with RFC 5322 comments', async () => {
  const message = {
    id: 'commented',
    threadId: 'thread',
    internalDate: '1',
    payload: {
      partId: '',
      mimeType: 'multipart/mixed',
      parts: [
        {
          partId: '0',
          mimeType: 'text/plain',
          headers: [{ name: 'Content-Disposition', value: 'inline (shown; in the body)' }],
          body: { data: encoded('Body text'), size: 9 }
        },
        {
          partId: '1',
          mimeType: 'text/plain',
          headers: [{ name: 'Content-Disposition', value: '(a file) attachment' }],
          body: { data: encoded('A file'), size: 6 }
        }
      ]
    }
  }
  respond({ 'threads/thread': { id: 'thread', messages: [message] } })
  const read = await run(new Gmail(async () => 'token', new AbortController().signal, 'h').thread('thread'))
  const shown = (read as { value: import('../src/shared/contracts').Thread }).value.messages[0]!
  expect(shown.text).toBe('Body text')
  expect(shown.attachments.map((file) => [file.id, file.filename, file.contentDisposition])).toEqual([['1', 'attachment', 'attachment']])
})

it("lists and reads Gmail's drafts by their own IDs, an older draft's `s:` one included, and leaves out one it can't read", async () => {
  const raw = encoded('From: Owner <owner@example.invalid>\r\nSubject: Older\r\n\r\nBody\r\n')
  respond({
    drafts: { drafts: [{ id: 'r-4472502265131620562' }, { id: 's:11762053156145956027' }, { id: 'bad id/with space' }] },
    'drafts/s%3A11762053156145956027': { id: 's:11762053156145956027', message: { id: 'm1', threadId: 't1', raw, labelIds: ['DRAFT'] } }
  })
  const gmail = new Gmail(async () => 'token', new AbortController().signal, 'c')
  const listed = await run(gmail.listDrafts())
  expect(listed).toEqual({ value: { drafts: [{ id: 'r-4472502265131620562' }, { id: 's:11762053156145956027' }] } })
  const read = await run(gmail.getDraft('s:11762053156145956027'))
  expect(read).toMatchObject({ value: { id: 's:11762053156145956027', message: { id: 'm1', threadId: 't1' } } })
})

it('reads a conversation nested 600 parts deep as unreadable, opened or observed', async () => {
  let part: Record<string, unknown> = { partId: 'leaf', mimeType: 'text/plain', body: { data: encoded('Leaf'), size: 4 } }
  for (let level = 0; level < 600; level++) part = { mimeType: 'multipart/mixed', parts: [part] }
  respond({
    'threads/deep': {
      id: 'deep',
      historyId: '1',
      messages: [{ id: 'm', threadId: 'deep', internalDate: '1', payload: part }]
    }
  })
  const gmail = new Gmail(async () => 'token', new AbortController().signal, 'deep')
  for (const read of [() => gmail.thread('deep'), () => gmail.observeThread('deep')] as (() => Promise<unknown>)[]) {
    const result = await run(read())
    expect('error' in result && result.error).toMatchObject({ code: 'invalid' })
  }
})
