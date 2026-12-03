import DOMPurify from 'dompurify'
import { boundedHtml } from './mail-document'
import { HIDDEN_CONTENTS } from '../shared/html-cost'
import { passed } from './verdicts'

// Mail HTML as the composer's editor takes it (a draft's body, a quote, a paste): the few elements
// and attributes it keeps. Its own module so the probe window (src/main/probe.ts) runs it as the
// composer does without the editor.
export const safeHtml = (html: string) => {
  // Bounded first: any parse of mail HTML parses its style sheets (see boundedHtml).
  const safe = DOMPurify.sanitize(boundedHtml(html), {
    ALLOWED_TAGS: [
      'p',
      'br',
      'strong',
      'b',
      'em',
      'i',
      'u',
      's',
      'ul',
      'ol',
      'li',
      'blockquote',
      'a',
      'img'
    ],
    ALLOWED_ATTR: ['href', 'title', 'src', 'alt'],
    ALLOW_DATA_ATTR: false,
    ADD_FORBID_CONTENTS: HIDDEN_CONTENTS,
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|cid:)/i
  })
  const document = new DOMParser().parseFromString(safe, 'text/html')
  document.querySelectorAll('img').forEach((image) => {
    if (!/^cid:[a-zA-Z0-9_.@-]{1,200}$/.test(image.getAttribute('src') || '')) image.remove()
  })
  return document.body.innerHTML
}

// Pasted or dropped HTML as the editor reads it, asking main nothing: what the window may not
// prepare yet reads as nothing here and goes in as its text first (paste.ts).
export const safePasted = (html: string) => (passed(html) ? safeHtml(html) : '')
