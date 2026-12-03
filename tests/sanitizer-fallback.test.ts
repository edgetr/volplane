// @vitest-environment node
// Supplemental: a sanitizer that fails on mail it isn't guarded against (as sanitize-html 2.18.0
// overflows the stack on nested <iframe>) leaves print and AI with the mail's text. No real mail.
import { expect, it, vi } from 'vitest'
vi.mock('electron', () => ({}))
vi.mock('sanitize-html', () => ({
  default: Object.assign(
    () => {
      throw new RangeError('Maximum call stack size exceeded')
    },
    { defaults: { allowedTags: [] } }
  )
}))
import { printDocument } from '../src/main/desktop'
import { mailText } from '../src/main/ai/context'
import type { Message } from '../src/shared/contracts'

const message: Message = {
  id: 'm',
  threadId: 't',
  from: 'News <news@example.invalid>',
  to: 'owner@example.invalid',
  subject: 'News',
  date: 0,
  labels: [],
  text: '',
  html: '<p>Kept &amp; read</p><p>Second</p>',
  attachments: []
}

it('prints and reads for AI the text of mail the sanitizer fails on', () => {
  expect(printDocument('News', [message])).toContain('<pre>Kept &#38; read\nSecond</pre>')
  expect(mailText(message).text).toBe('Kept & read\nSecond')
})
