import { describe, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({ ipcMain: {}, shell: {} }))
import { requests, results, READ_SCOPE, ReaderShortcut } from '../src/shared/contracts'
import { assertMailScope, matchesState } from '../src/main/auth/oauth'
import { trustedSender } from '../src/main/ipc'
import { spellingGuesses } from '../src/main/spelling'
import { foldQuote, mailDocument, mailLinks, readerDocuments } from '../src/renderer/mail-document'
import { mailtoFields } from '../src/shared/drafts'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'

// CSS as the engine serialises it, compared without its spaces, quotes and closing semicolons.
const css = (text: string) => text.replace(/&quot;/g, '"').replace(/;\s*(?=[}"]|$)/g, '').replace(/["'\s]/g, '')

describe('untrusted boundary inputs', () => {
  it('rejects path traversal, unsafe link schemes and token-bearing results', () => {
    expect(requests.thread.safeParse({ id: '../../credentials' }).success).toBe(false)
    expect(
      requests.downloadAttachment.safeParse({
        accountId: 'account',
        threadId: 'thread',
        messageId: 'message',
        attachmentId: '../../file',
        path: '/private/file'
      }).success
    ).toBe(false)
    expect(requests.openLink.safeParse({ url: 'file:///etc/passwd' }).success).toBe(false)
    expect(requests.openLink.safeParse({ url: 'javascript:alert(1)' }).success).toBe(false)
    expect(results.connect.safeParse({ accessToken: 'private' }).success).toBe(false)
  })
  it('resolves only the selected message CID map and keeps remote images blocked', () => {
    const result = mailDocument(
      '<img src="cid:owned" alt="inline"><img src="https://evil.test/pixel"><img src="data:image/svg+xml,bad">',
      '',
      false,
      { 'cid:owned': { src: 'data:image/png;base64,iVBORw0KGgo=' } }
    )
    expect(result).toContain('data:image/png;base64,iVBORw0KGgo=')
    expect(result).not.toContain('https://evil.test')
    expect(result).not.toContain('svg+xml,bad')
  })
  it('requires the exact application frame and URL', () => {
    const mainFrame = { url: 'file:///app/index.html' },
      contents = { mainFrame }
    const window = { webContents: contents } as unknown as BrowserWindow
    const event = { sender: contents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent
    expect(trustedSender(event, window, mainFrame.url)).toBe(true)
    expect(
      trustedSender(
        { ...event, senderFrame: { url: mainFrame.url } as Electron.WebFrameMain },
        window,
        mainFrame.url
      )
    ).toBe(false)
    expect(trustedSender(event, window, 'file:///other.html')).toBe(false)
  })
  it('mailto links become bounded, validated message fields or nothing', () => {
    expect(
      mailtoFields(
        'MAILTO:ada@example.test,bob@example.test?CC=cy%40example.test&bcc=%22Dee%2C%20D%22%20%3Cdee%40example.test%3E&subject=Plan%20%26%20notes+v2&body=Line%20one%0D%0ALine%20two%0Athree&to=eve@example.test&x-mailer=ignored'
      )
    ).toEqual({
      to: 'ada@example.test, bob@example.test, eve@example.test',
      cc: 'cy@example.test',
      bcc: '"Dee, D" <dee@example.test>',
      subject: 'Plan & notes+v2',
      text: 'Line one\nLine two\nthree'
    })
    expect(mailtoFields('mailto:')).toEqual({ to: '', cc: '', bcc: '', subject: '', text: '' })
    expect(mailtoFields('mailto:?subject=a&subject=b#fragment')?.subject).toBe('a')
    // A header can't be split into another: line breaks in the subject become spaces.
    expect(mailtoFields('mailto:ada@example.test?subject=Hi%0D%0ABcc:%20x@example.test')).toEqual({
      to: 'ada@example.test',
      cc: '',
      bcc: '',
      subject: 'Hi Bcc: x@example.test',
      text: ''
    })
    for (const url of [
      'mailto:not-an-address',
      'mailto:ada@example.test?cc=nobody',
      'mailto:ada@example.test%0D%0Abcc:x@example.test',
      'mailto:ada@example.test?subject=%E0%A4%A',
      `mailto:ada@example.test?body=${'a'.repeat(4096)}`,
      'https://example.com/?to=ada@example.test',
      'javascript:mailto:ada@example.test'
    ])
      expect(mailtoFields(url)).toBeNull()
  })
  it('reader shortcut capability cannot carry arbitrary commands', () => {
    expect(ReaderShortcut.safeParse('refresh').success).toBe(true)
    for (const value of ['openLink', 'next', 'send', { id: 'refresh', accessToken: 'private' }])
      expect(ReaderShortcut.safeParse(value).success).toBe(false)
  })
  it('checks OAuth state and rejects missing or broader Gmail scopes', () => {
    expect(matchesState('random-state', 'random-state')).toBe(true)
    expect(matchesState(null, 'random-state')).toBe(false)
    expect(matchesState('random-statz', 'random-state')).toBe(false)
    expect(() => assertMailScope(`openid email profile ${READ_SCOPE}`)).not.toThrow()
    expect(() => assertMailScope('openid email')).toThrow()
    expect(() => assertMailScope(`openid email profile ${READ_SCOPE}`, true)).toThrow()
    expect(() => assertMailScope(`${READ_SCOPE} https://mail.google.com/`)).toThrow()
  })
  it('removes scripts, forms, navigation and every remote resource from message HTML', () => {
    const payload =
      '<script>parent.volplane.disconnect({})</script><form action="https://evil.test"><input></form><iframe src="https://evil.test"></iframe><img src="https://evil.test/pixel"><p style="background:url(https://evil.test)">Readable text</p><a href="javascript:alert(1)">unsafe</a><a href="https://example.com">Safe link</a>'
    const result = mailDocument(payload, '', false)
    expect(result).toContain('Readable text')
    expect(result).not.toMatch(/<script|<form|<iframe|<img(?![^>]*src="data:image\/svg\+xml,)|javascript:|evil\.test|parent\.volplane/)
    expect(result).toContain('href="https://example.com" target="_blank" rel="noopener noreferrer"')
    expect(mailDocument('<style>@import url(https://t.test/a.css); p{background:url(https://t.test/p.gif)}</style><p>x</p>', '', false)).not.toContain('t.test')
    const styled = mailDocument('<style>.lead{color:#123456}</style><p class="lead">x</p>', '', false)
    // Kept as the sender wrote it.
    expect(styled).toContain('.lead{color:#123456}')
    expect(mailDocument('<a href="https://x.test" style="position:fixed;inset:0">x</a>', '', false)).not.toMatch(/position\s*:\s*fixed/)
    // A mail's dark and light rules never follow the frame's own preference: in the light theme
    // its light design shows (never white text on white), and mail written for dark mode shows its
    // dark rules in the dark theme.
    const written = '<style>@media (prefers-color-scheme: dark){p{color:#fffffe}} @media (prefers-color-scheme:light) and (max-width:599px){p{margin:0}}</style><p>x</p>'
    for (const dark of [false, true]) {
      // As written: the measured document goes without the dark reader's colours.
      const schemes = readerDocuments(written, '', dark).measured
      expect(schemes).not.toMatch(/prefers-color-scheme\s*:\s*(dark|light)/)
      expect(css(schemes)).toContain(css(dark ? '@media (min-width:0){p{color:#fffffe}}' : '@media (max-width:0px){p{color:#fffffe}}'))
      expect(css(schemes)).toContain(css(dark ? '@media (max-width:0px) and (max-width:599px)' : '@media (min-width:0) and (max-width:599px)'))
    }
    expect(result).toContain("default-src 'none'")
    expect(mailLinks(payload)).toEqual([{ label: 'Safe link', url: 'https://example.com' }])
  })
  it('folds only the quoted history that ends a reply', () => {
    const reply = foldQuote(
      '<style>p{margin:0}</style><div>Thanks!</div><div>On Fri, Oct 23, 2026, A &lt;a@x.test&gt; wrote:</div><blockquote type="cite">old</blockquote>',
      ''
    )
    expect(reply.folded).toBe(true)
    expect(reply.html).toContain('Thanks!')
    expect(reply.html).toContain('p{margin:0}')
    expect(reply.html).not.toMatch(/old|wrote/)
    // A reply written between quotes, a forward and a quote with nothing above stay whole.
    expect(foldQuote('<blockquote type="cite">q</blockquote><p>answer</p>', '').folded).toBe(false)
    expect(foldQuote('<p>fyi</p><div class="gmail_quote">---------- Forwarded message ---------<br>x</div>', '').folded).toBe(false)
    expect(foldQuote('<div class="gmail_quote">only</div>', '').folded).toBe(false)
    const plain = foldQuote('', 'Sounds good\n\nOn Mon, B <b@x.test> wrote:\n> earlier\n>\n> more\n')
    expect(plain).toEqual({ html: '', text: 'Sounds good', folded: true })
    expect(foldQuote('', '> a\nmy answer\n> b\nmine').folded).toBe(false)
    // A block holding the reply and the attribution keeps the reply.
    const mixed = foldQuote('<div>Hi Alex,</div><div>Use the revised address.<br>On Friday, Alex wrote:</div><blockquote type="cite">old</blockquote>', '')
    expect(mixed.html).toContain('Use the revised address.')
    expect(mixed.html).not.toContain('old')
    // Unbounded history (Outlook) stays whole, so an answer below it is never hidden.
    expect(foldQuote('<p>Intro</p><div id="appendonsend"></div><hr><div id="divRplyFwdMsg">From: A</div><div>old</div><p>new answer</p>', '').folded).toBe(false)
    // Gmail's block folds whole, unless an answer was written inside it below the quote.
    const gmail = foldQuote('<div>Sure</div><div class="gmail_quote gmail_quote_container"><div class="gmail_attr">On Fri, Oct 23, 2026 at 2:21 PM A &lt;a@x.test&gt; wrote:<br></div><blockquote class="gmail_quote">old</blockquote></div>', '')
    expect(gmail.html).toBe('<div>Sure</div>')
    expect(foldQuote('<div>Hi</div><div class="gmail_quote_container"><div class="gmail_attr">On Fri, A wrote:</div><blockquote class="gmail_quote">old</blockquote>my answer</div>', '').folded).toBe(false)
    // A multi-line block, a hidden preheader and a forward after a wrapper keep the message whole.
    const pre = foldQuote('<div>Hi</div><div style="white-space:pre-wrap">Use the revised address.\nOn Fri, Oct 23, Bea &lt;b@x.test&gt; wrote:</div><blockquote type="cite">old</blockquote>', '')
    expect(pre.html).toContain('Use the revised address.')
    expect(foldQuote('<div style="display:none">Preview text</div><blockquote type="cite">Entire message</blockquote>', '').folded).toBe(false)
    expect(foldQuote('<style>.pre{display:none}</style><div class="pre">Preview</div><blockquote type="cite">Entire message</blockquote>', '').folded).toBe(false)
    expect(foldQuote('<div>FYI</div>\n<div><div>Begin forwarded message:</div></div>\n<blockquote type="cite">x</blockquote>', '').folded).toBe(false)
    // A reply sentence ending in "wrote:" stays; the reply's own images keep it from vanishing.
    const sentence = foldQuote('<div>Hi</div><div>On 23 October, I disagreed with what Alice wrote:</div><blockquote type="cite">q</blockquote>', '')
    expect(sentence.html).toContain('I disagreed')
    expect(foldQuote('', 'Hi\nOn 23 October, I disagreed with what Alice wrote:\n> q').folded).toBe(false)
    expect(foldQuote('<p>Screenshot:</p><img src="cid:answer"><blockquote type="cite">old</blockquote>', '').html).toContain('cid:answer')
    expect(foldQuote('<div>Hi</div><div class="gmail_quote"><div class="gmail_attr">On Fri, Oct 23, 2026 at 2:21 PM A &lt;a@x.test&gt; wrote:</div><blockquote class="gmail_quote">old</blockquote><img src="cid:x"></div>', '').folded).toBe(false)
    // Zero-height preheaders, and hiding rules that sit inside the quote, show nothing.
    expect(foldQuote('<div style="height:0;overflow:hidden">Preview</div><blockquote type="cite">Entire message</blockquote>', '').folded).toBe(false)
    expect(foldQuote('<div class="p">Preview</div><blockquote type="cite"><style>.p{display:none}</style>Entire message</blockquote>', '').folded).toBe(false)
    // A forward's marker above its header lines keeps it whole.
    expect(foldQuote('<div>FYI</div><div>Begin forwarded message:</div><div>From: A &lt;a@x.test&gt;</div><div>Subject: S</div><div>Date: D</div><div>To: B</div><blockquote type="cite">body</blockquote>', '').folded).toBe(false)
    // A long style comment is scanned in one pass.
    const started = performance.now()
    foldQuote(`<style>/* ${'x'.repeat(160_000)} */</style><div>ok</div><div>On Fri, Oct 23, 2026 at 2:21 PM, A &lt;a@x.test&gt; wrote:</div><blockquote type="cite">q</blockquote>`, '')
    expect(performance.now() - started).toBeLessThan(200)
    // Thousands of quotes are not each scanned to the end of the message.
    const many = performance.now()
    expect(foldQuote('<p>Answer</p>' + '<blockquote type="cite">old</blockquote><p>answer</p>'.repeat(4000), '').folded).toBe(false)
    expect(performance.now() - many).toBeLessThan(500)
    // A sentence of the reply above an address line is no attribution.
    expect(foldQuote('', 'Thanks.\nOn the deadline, I need another week.\nBea <b@example.test> wrote:\n> Old message').folded).toBe(false)
    // A forward marked above its quote, a plain quote without attribution and a body of CSS stay.
    expect(foldQuote('<div>FYI</div><div>Begin forwarded message:</div><blockquote type="cite">x</blockquote>', '').folded).toBe(false)
    expect(foldQuote('', 'Choose rows where:\n> 5').folded).toBe(false)
    expect(foldQuote('<div><style>div{color:red}</style><blockquote type="cite">Entire message</blockquote></div>', '').folded).toBe(false)
    // Plain-text clients wrap a long attribution over two lines.
    expect(foldQuote('', 'Yes\n\nOn Mon, Oct 20, 2026 at 3:00 PM Bea <\nb@x.test> wrote:\n> q').text).toBe('Yes')
  })
})

it('spelling helper never hands option-shaped input to osascript', async () => {
  for (const word of ['-e', '--', '-l', 'a b', 'x;y']) expect(await spellingGuesses(word, '-e 1')).toEqual([])
})
