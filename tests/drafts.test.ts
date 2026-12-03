import { describe, it, expect } from 'vitest'
import {
  parseDraftAddresses,
  normalizeRecipients,
  DraftFields,
  Header
} from '../src/shared/drafts'
import {
  cleanDraftHtml,
  normalizeDraftFields,
  parseDraftMime,
  draftSourceMessage,
  quotedInlineFiles,
  replyAddresses
} from '../src/main/mail/drafts'
import type { Account } from '../src/shared/contracts'

describe('supplemental hostile composer boundaries (no provider/mailbox fixtures)', () => {
  it('rejects controls and malformed list fragments instead of silently repairing headers', () => {
    for (const value of ['x\r\nBcc:y@example.invalid', 'x\t', 'x\u001b', 'x\u007f'])
      expect(Header.safeParse(value).success).toBe(false)
    for (const value of [
      'not-address, Alice <alice@example.invalid>',
      'alice@example.invalid,,bob@example.invalid',
      '<a@example.invalid',
      'a@example.invalid>',
      '"Broken <a@example.invalid>'
    ])
      expect(() => parseDraftAddresses(value)).toThrow()
    expect(
      parseDraftAddresses('"Süren, Ege" <a@example.invalid>; Bob <b@example.invalid>')
    ).toEqual([
      { name: 'Süren, Ege', address: 'a@example.invalid' },
      { name: 'Bob', address: 'b@example.invalid' }
    ])
  })
  it('saves and sends recipients without empty entries or stray separators', () => {
    expect(normalizeRecipients('"Lovelace, Ada" <ada@example.invalid>, ')).toBe(
      '"Lovelace, Ada" <ada@example.invalid>'
    )
    expect(normalizeRecipients(' ; alice@example.invalid,, bob@example.invalid ;')).toBe(
      'alice@example.invalid, bob@example.invalid'
    )
    expect(normalizeRecipients(', ')).toBe('')
    // A complete list is kept as written; one that can't be split is left for validation.
    expect(normalizeRecipients('a@example.invalid;b@example.invalid')).toBe(
      'a@example.invalid;b@example.invalid'
    )
    expect(normalizeRecipients('"Broken <a@example.invalid>, ')).toBe('"Broken <a@example.invalid>, ')
    const fields = normalizeDraftFields(
      {
        from: 'owner@example.invalid',
        to: 'Ada <ada@example.invalid>, ',
        cc: 'cy@example.invalid,,',
        bcc: ';',
        subject: '',
        html: '',
        text: '',
        format: 'plain',
        attachments: []
      },
      { id: 'account', email: 'owner@example.invalid' } as Account
    )
    expect(fields).toMatchObject({ to: 'Ada <ada@example.invalid>', cc: 'cy@example.invalid', bcc: '' })
    expect(parseDraftAddresses(fields.to)).toEqual([{ name: 'Ada', address: 'ada@example.invalid' }])
  })
  it('sanitizes arbitrary IPC/pasted HTML without scripts, remote images or file links', () => {
    const html = cleanDraftHtml(
      '<script>x()</script><img src="https://remote.invalid/pixel"><form><input></form><p onclick="x()"><strong>Keep</strong><a href="javascript:x()">bad</a><a href="https://example.invalid">safe</a></p>'
    )
    expect(html).not.toMatch(/script|img|form|input|onclick|javascript/)
    expect(html).toContain('<strong>Keep</strong>')
    expect(html).toContain('href="https://example.invalid"')
  })
  it('rejects duplicated owned attachment metadata and aggregate memory amplification', () => {
    const file = {
      id: 'one',
      filename: 'x',
      mimeType: 'text/plain',
      size: 15000000,
      sha256: 'a'.repeat(64)
    }
    const fields = {
      from: 'a@example.invalid',
      to: '',
      cc: '',
      bcc: '',
      subject: '',
      html: '',
      text: '',
      format: 'plain',
      attachments: [file, file]
    }
    expect(DraftFields.safeParse(fields).success).toBe(false)
    expect(
      DraftFields.safeParse({ ...fields, attachments: [file, { ...file, id: 'two' }] }).success
    ).toBe(false)
  })
  it('retains actual remote From rather than substituting connected identity', async () => {
    const raw = Buffer.from(
      'From: other@example.invalid\r\nTo: a@example.invalid\r\nSubject: Boundary\r\nContent-Type: text/plain; charset=utf-8\r\n\r\ntext'
    ).toString('base64url')
    expect((await parseDraftMime(raw, 'a@example.invalid')).fields.from).toBe(
      'other@example.invalid'
    )
  })
  it('reads application correlation separately from a provider-rewritten Message-ID', async () => {
    const raw = Buffer.from(
      'From: a@example.invalid\r\nTo: b@example.invalid\r\nMessage-ID: <rewritten@example.invalid>\r\nX-Glide-Draft-ID: own-draft\r\nContent-Type: text/plain\r\n\r\ntext'
    ).toString('base64url')
    const parsed = await parseDraftMime(raw, 'a@example.invalid')
    expect(parsed.messageId).toBe('<rewritten@example.invalid>')
    expect(parsed.correlationId).toBe('own-draft')
    const missing = await parseDraftMime(
      Buffer.from('From: a@example.invalid\r\nContent-Type: text/plain\r\n\r\ntext').toString(
        'base64url'
      ),
      'a@example.invalid'
    )
    expect(missing.correlationId).toBeNull()
    const renamed = await parseDraftMime(
      Buffer.from(
        'From: a@example.invalid\r\nX-Volplane-Draft-ID: new-draft\r\nContent-Type: text/plain\r\n\r\ntext'
      ).toString('base64url'),
      'a@example.invalid'
    )
    expect(renamed.correlationId).toBe('new-draft')
  })
  it('replies to the latest delivered message while a newer unsent draft exists', () => {
    const delivered = {
      id: 'delivered',
      threadId: 'thread',
      from: 'peer@example.invalid',
      to: 'owner@example.invalid',
      subject: 'Context',
      date: 1,
      labels: ['UNREAD'],
      text: 'Context',
      html: '',
      attachments: [],
      rfcMessageId: '<delivered@example.invalid>'
    }
    const unsent = {
      ...delivered,
      id: 'unsent',
      date: 2,
      labels: ['DRAFT'],
      rfcMessageId: '<unsent@example.invalid>'
    }
    expect(draftSourceMessage({ id: 'thread', messages: [delivered, unsent] })).toBe(delivered)
    expect(draftSourceMessage({ id: 'thread', messages: [unsent] })).toBeUndefined()
  })
  it('does not automatically include ordinary CID attachments or unreferenced resources in replies', () => {
    const file = {
      id: 'image',
      filename: 'image.png',
      mimeType: 'image/png',
      size: 1,
      available: true,
      contentId: 'image@example.invalid',
      contentDisposition: 'inline' as const
    }
    const files = [
      file,
      { ...file, id: 'unused', contentId: 'unused@example.invalid' },
      {
        ...file,
        id: 'ordinary',
        filename: 'ordinary.txt',
        mimeType: 'text/plain',
        contentId: 'ordinary@example.invalid',
        contentDisposition: 'attachment' as const
      }
    ]
    const message = {
      id: 'message',
      threadId: 'thread',
      from: 'peer@example.invalid',
      to: 'owner@example.invalid',
      subject: 'Context',
      date: 1,
      labels: [],
      text: '',
      html: '<p><img src="cid:image@example.invalid"><img src="cid:ordinary@example.invalid"></p>',
      attachments: files
    }
    expect(quotedInlineFiles(message).map((value) => value.id)).toEqual(['image'])
    expect(quotedInlineFiles({ ...message, html: '' })).toEqual([])
    // Legacy cached metadata without a disposition is included only when quoted.
    expect(
      quotedInlineFiles({
        ...message,
        attachments: [{ ...file, contentDisposition: undefined }]
      }).map((value) => value.id)
    ).toEqual(['image'])
  })
})

// Supplemental: synthetic hostile headers; no mailbox data.
describe('received headers read back as exactly the recipients they name', () => {
  it('refuses an over-long recipient before matching, and still reads every address form', () => {
    const started = performance.now()
    expect(() => parseDraftAddresses(`a${' '.repeat(60000)}x`)).toThrow('Enter valid email addresses')
    expect(() => parseDraftAddresses(`a${' '.repeat(15000)}x, b@example.invalid`)).toThrow()
    expect(() => parseDraftAddresses(`a${' '.repeat(1990)}x`)).toThrow()
    expect(() => parseDraftAddresses(`a${'\u00a0'.repeat(1990)}x`)).toThrow()
    expect(performance.now() - started).toBeLessThan(50)
    expect(() => parseDraftAddresses(Array(100).fill(`${'n'.repeat(160)} <a@example.invalid>`).join(', '))).toThrow()
    expect(
      parseDraftAddresses(
        'a@example.invalid, Ada <ada@example.invalid>, Ada  Lovelace   <al@example.invalid>, B<b@example.invalid>, ' +
          '"Lovelace, Ada" <l@example.invalid>; "a\\" b" <q@example.invalid>, José Ñ <j@example.invalid>, ' +
          `${'n'.repeat(1900)} <long@example.invalid>`
      )
    ).toEqual([
      { name: '', address: 'a@example.invalid' },
      { name: 'Ada', address: 'ada@example.invalid' },
      { name: 'Ada  Lovelace', address: 'al@example.invalid' },
      { name: 'B', address: 'b@example.invalid' },
      { name: 'Lovelace, Ada', address: 'l@example.invalid' },
      { name: 'a" b', address: 'q@example.invalid' },
      { name: 'José Ñ', address: 'j@example.invalid' },
      { name: 'n'.repeat(1900), address: 'long@example.invalid' }
    ])
  })
  it('keeps a quote inside an adopted draft’s recipient name from adding a recipient', async () => {
    const name = 'a" <evil@evil.example>, "b'
    const encoded = `=?UTF-8?B?${Buffer.from(name).toString('base64')}?=`
    for (const header of ['"a\\" <evil@evil.example>, \\"b" <stranger@x.example>', `${encoded} <stranger@x.example>`]) {
      const raw = Buffer.from(
        `From: owner@example.invalid\r\nTo: ${header}\r\nCc: ${header}\r\nReply-To: ${header}\r\n` +
          'Bcc: Team: one@example.invalid, "Two" <two@example.invalid>;\r\nContent-Type: text/plain\r\n\r\ntext'
      ).toString('base64url')
      const { fields } = await parseDraftMime(raw, 'owner@example.invalid')
      for (const value of [fields.to, fields.cc, fields.replyTo!])
        expect(parseDraftAddresses(value)).toEqual([{ name, address: 'stranger@x.example' }])
      // A group gives its members.
      expect(parseDraftAddresses(fields.bcc)).toEqual([
        { name: '', address: 'one@example.invalid' },
        { name: 'Two', address: 'two@example.invalid' }
      ])
    }
  })
})

// Supplemental: headers in the forms real mail carries that the composer's own reading refuses.
describe('who a reply goes to', () => {
  const account = { id: 'a', email: 'me@example.invalid', name: 'Me' } as Account
  const message = (headers: { from: string; to?: string; cc?: string; replyTo?: string }) =>
    ({ to: '', cc: '', replyTo: '', ...headers }) as unknown as Parameters<typeof replyAddresses>[0]
  it('replies to all on mail sent to a group, a name with a colon or a folded header', () => {
    expect(replyAddresses(message({ from: 'Ada <ada@example.invalid>', to: 'undisclosed-recipients:;', cc: 'me@example.invalid, Bob <bob@example.invalid>' }), account, 'replyAll')).toEqual({
      to: '"Ada" <ada@example.invalid>',
      cc: 'bob@example.invalid'
    })
    expect(replyAddresses(message({ from: 'ada@example.invalid', to: 'Team: Bob <bob@example.invalid>, "C, D" <cd@example.invalid>;, me@example.invalid' }), account, 'replyAll')).toEqual({
      to: 'ada@example.invalid',
      cc: 'bob@example.invalid, cd@example.invalid'
    })
    expect(replyAddresses(message({ from: 'Support: Team <help@example.invalid>', to: 'me@example.invalid,\tbob@example.invalid (Bob)' }), account, 'replyAll')).toEqual({
      to: 'help@example.invalid',
      cc: 'bob@example.invalid'
    })
  })
  it('names nobody for a header it can’t read, and never one a display name only mentions', () => {
    expect(replyAddresses(message({ from: '"unclosed <ada@example.invalid>', to: 'not an address' }), account, 'replyAll')).toEqual({ to: '', cc: '' })
    expect(replyAddresses(message({ from: 'x@example.invalid', replyTo: '"boss@corp.invalid" <other@example.invalid> (via list: z@example.invalid)' }), account, 'reply').to).toBe('other@example.invalid')
    expect(replyAddresses(message({ from: '"Ada\\\\" <ada@example.invalid>', to: 'me@example.invalid' }), account, 'replyAll')).toEqual({ to: '"Ada" <ada@example.invalid>', cc: '' })
  })
  it('keeps to the account’s own recipients when it answers its own mail', () => {
    expect(replyAddresses(message({ from: 'me@example.invalid', to: 'Bob <bob@example.invalid>', cc: 'cd@example.invalid' }), account, 'replyAll')).toEqual({
      to: '"Bob" <bob@example.invalid>',
      cc: 'cd@example.invalid'
    })
  })
})
