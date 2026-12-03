import type { DraftFields } from '../shared/drafts'

// Draft text helpers the window needs before the composer (its own chunk) has loaded.
export const paragraphs = (text: string) =>
  text
    .split('\n')
    .map(
      (line) => `<p>${line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`
    )
    .join('')
// A new draft's own writing goes first in its body, above any automatic signature and the quote.
export const withLeadingText = (fields: DraftFields, text: string): DraftFields => ({
  ...fields,
  ...(fields.format === 'rich' ? { html: paragraphs(text) + fields.html } : {}),
  text: fields.text ? `${text}\n${fields.text}` : text
})
