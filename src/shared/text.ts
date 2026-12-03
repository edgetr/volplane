const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
const INVISIBLE =
  /[­͏؜ᅟᅠ឴឵᠎​-‏‪-‮⁠-⁯ㅤ﻿ﾠ]/g

// Characters that change how the text around them reads without showing themselves: controls,
// format characters (bidi overrides and isolates, zero-width spaces and joiners), line and
// paragraph separators and every other default-ignorable code point.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu
export const hasHidden = (value: string) => new RegExp(HIDDEN.source, 'u').test(value)
// A display name as a card shows it: hidden characters removed, spaces collapsed.
export const shownName = (value: string) => value.replace(HIDDEN, '').replace(/\s+/g, ' ').trim()

// Characters that show nothing where a message is read: every default-ignorable code point (bidi
// overrides and isolates, zero-width spaces, tag characters, fillers) and the blank Braille
// cell, except the joiners and the two selectors that scripts and emoji are written with.
const UNSEEN = /(?![\u200c\u200d\ufe0e\ufe0f])\p{Default_Ignorable_Code_Point}|\u2800/gu
// Text a model wrote, as a card can show all of it before it is sent or run: nothing unseen in
// it, and nothing pushed out of sight (a card shows its first lines): a run of blank lines is one
// blank line, and a run of spaces or joiners is short.
export const shownBody = (value: string) =>
  value
    .replace(/[\u0085\u2028\u2029]/g, '\n')
    .replace(UNSEEN, '')
    .replace(/[\u200c\u200d]{2,}/g, (run) => run[0]!)
    .replace(/[^\S\n]{17,}/g, (run) => run.slice(0, 16))
    .replace(/\n(?:[^\S\n]*\n){2,}/g, '\n\n')

// One RFC 2047 encoded word: =?charset?B?base64?= or =?charset?Q?quoted?=. Only this strict form
// is decoded; anything else that starts like one is left as it is, and `mayEncode` catches it.
const ENCODED = /=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/
const base64Bytes = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
function quotedBytes(text: string) {
  const bytes: number[] = []
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!
    if (char === '_') bytes.push(0x20)
    else if (char === '=') {
      const hex = text.slice(index + 1, index + 3)
      if (!/^[0-9a-f]{2}$/i.test(hex)) throw new Error('Malformed encoded word.')
      bytes.push(Number.parseInt(hex, 16))
      index += 2
    } else bytes.push(char.charCodeAt(0))
  }
  return Uint8Array.from(bytes)
}
// A header phrase with its RFC 2047 encoded words decoded (the space between two adjacent ones
// dropped, as the RFC says), as a mail client shows it; null when one cannot be decoded.
export function decodeWords(value: string): string | null {
  let failed = false
  const decoded = value
    .replace(new RegExp(`(${ENCODED.source})\\s+(?=${ENCODED.source})`, 'g'), '$1')
    .replace(new RegExp(ENCODED.source, 'g'), (word, charset: string, kind: string, text: string) => {
      try {
        const bytes = kind.toUpperCase() === 'B' ? base64Bytes(text) : quotedBytes(text)
        // RFC 2231 may add a language after the charset.
        return new TextDecoder(charset.replace(/\*.*$/, ''), { fatal: true }).decode(bytes)
      } catch {
        failed = true
        return word
      }
    })
  return failed ? null : decoded
}
// Every encoded word starts with "=?", however leniently a mail client reads the rest (spaces
// inside it, either case, unknown charsets), so text without it has none to decode.
export const mayEncode = (value: string) => value.includes('=?')
// The name a card shows for a header's display name, which is exactly the name the message it
// makes is sent with: encoded words decoded first, then hidden characters, quotes and backslashes
// removed. None when it cannot be decoded or still has an "=?" a mail client could decode.
export function cardName(value: string) {
  const decoded = decodeWords(value)
  const name = decoded === null ? '' : shownName(decoded.replace(/["\\]/g, ''))
  return mayEncode(name) ? '' : name
}
// Whether a name or address could read differently once sent than as written: hidden characters,
// or an "=?" that a mail client may decode as an encoded word.
export const readsDifferently = (value: string) => hasHidden(value) || mayEncode(value)

// Preheader filler (zero-width joiners, combining grapheme joiners) that renders as blank noise.
export function visibleText(value: string) {
  return value.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim()
}

// Gmail API snippets are HTML-escaped; decode them once, when they are downloaded.
export function plainSnippet(value: string) {
  return visibleText(
    value.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (entity, body: string) => {
      if (body[0] !== '#') return NAMED[body.toLowerCase()] ?? entity
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code)
        : entity
    })
  )
}

export const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const URLS = /\b(?:https?:\/\/|mailto:)[^\s<>"]+/gi
const CLOSING: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
const PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', "'", '*'])
const MAX_URL = 4096
// Plain text as HTML, with its http, https and mailto URLs as links (the reader validates every
// link again). Punctuation that ends a sentence ends the URL; a closing bracket stays only when
// the URL opened one. Each candidate costs time linear in its length: only the run of punctuation
// and closing brackets at its end can be trimmed, so one longer than the limit without that run
// is skipped first, and brackets are counted once.
export function linkifyText(text: string) {
  let html = '',
    at = 0
  for (const match of text.matchAll(URLS)) {
    const candidate = match[0]
    let core = candidate.length
    while (core > 0 && (PUNCTUATION.has(candidate[core - 1]!) || candidate[core - 1]! in CLOSING)) core--
    if (core > MAX_URL) continue
    const count: Record<string, number> = { '(': 0, ')': 0, '[': 0, ']': 0, '{': 0, '}': 0 }
    for (const char of candidate) if (char in count) count[char]!++
    let end = candidate.length
    while (end > core) {
      const last = candidate[end - 1]!
      const open = CLOSING[last]
      if (PUNCTUATION.has(last)) end--
      else if (open && count[open]! < count[last]!) {
        count[last]!--
        end--
      } else break
    }
    const url = candidate.slice(0, end)
    if (url.length > MAX_URL || /^(?:https?:\/\/|mailto:)$/i.test(url)) continue
    html += `${escapeHtml(text.slice(at, match.index))}<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`
    at = match.index + url.length
  }
  return html + escapeHtml(text.slice(at))
}
