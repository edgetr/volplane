import { expect, it } from 'vitest'
import { quoteHtml } from '../src/main/mail/drafts'

// Isolated input shaped like Gmail's quoted plain-text history; no mailbox data.
it('reply quotes keep line structure instead of collapsing the history into one line', () => {
  const html =
    '<div dir="ltr">Thanks<br></div><div class="gmail_quote"><blockquote>' +
    '<div style="white-space:pre-wrap">Dear team,\r\n\r\n&gt; Earlier &lt;line&gt;\r\nSee <a href="https://example.com">link</a></div>' +
    '</blockquote></div><div>First</div><div>Second</div><script>alert(1)</script><style>p{}</style>'
  const quoted = quoteHtml(html)
  expect(quoted).toContain('Dear team,<br /><br />&gt; Earlier &lt;line&gt;<br />See ')
  expect(quoted).toContain('<p>First</p><p>Second</p>')
  expect(quoted).toContain('<blockquote>')
  expect(quoted).not.toMatch(/&amp;gt;|<script|<style|alert|style=/)
})

// Supplemental: synthetic hostile markup, nesting deep with stray close tags.
it('quotes mail too heavy for the sanitizer’s parser as its text, in linear time', () => {
  const html = `${'<b>'.repeat(60000)}Deep &amp; done${'</i>'.repeat(60000)}`
  const started = performance.now()
  const quoted = quoteHtml(html)
  expect(performance.now() - started).toBeLessThan(1500)
  expect(quoted).toBe('<p>Deep &amp; done</p>')
  // Whitespace-keeping text still keeps its lines inside and only inside a <pre> that's open.
  expect(quoteHtml('<pre><b>a\nb</b></pre><p>c\nd</p>')).toBe('<p><b>a<br />b</b></p><p>c\nd</p>')
})
