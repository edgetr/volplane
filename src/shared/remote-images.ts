// What main and the reader each read from a message body to name its remote images, so the URLs
// the reader asks for are the ones main finds in the message it holds. Main fetches only URLs it
// found itself; the reader's list only narrows them to what it shows.

// At most this many remote images per message, as for the images a message carries itself.
export const REMOTE_IMAGE_COUNT = 100
export const REMOTE_URL_LENGTH = 4096

// A remote image URL as a key: the value as written, trimmed, when it is an absolute http(s) URL
// without credentials. Anything else (cid:, data:, relative, javascript:) is not one.
export function remoteImageUrl(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim()
  if (!trimmed || trimmed.length > REMOTE_URL_LENGTH || !/^https?:\/\//i.test(trimmed)) return null
  try {
    const url = new URL(trimmed)
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      !url.hostname
    )
      return null
    return trimmed
  } catch {
    return null
  }
}

// The srcset candidate an <img> without a src shows: the widest (or densest) one, at most 2x, as
// a browser would pick on a high-density screen. Linear in the attribute's length.
export function srcsetCandidate(srcset: string | null | undefined): string | null {
  let best: { url: string; score: number } | null = null,
    smallest: { url: string; score: number } | null = null
  // As HTML reads it: a URL is a run without spaces (commas inside it are its own, a trailing one
  // ends the candidate), then descriptors up to the next comma.
  const text = (srcset ?? '').slice(0, 20000)
  const candidates: [string, string][] = []
  for (let at = 0; at < text.length;) {
    while (at < text.length && /[\s,]/.test(text[at]!)) at++
    let end = at
    while (end < text.length && !/\s/.test(text[end]!)) end++
    let url = text.slice(at, end)
    at = end
    let descriptor = ''
    if (url.endsWith(',')) url = url.replace(/,+$/, '')
    else {
      const comma = text.indexOf(',', at)
      descriptor = text.slice(at, comma < 0 ? text.length : comma).trim()
      at = comma < 0 ? text.length : comma + 1
    }
    if (url) candidates.push([url, descriptor])
  }
  for (const [url, descriptor] of candidates) {
    const value = Number.parseFloat(descriptor)
    const score = /w$/i.test(descriptor) ? value / 600 : /x$/i.test(descriptor) ? value : 1
    if (!Number.isFinite(score) || score <= 0) continue
    if (!smallest || score < smallest.score) smallest = { url, score }
    if (score <= 2.5 && (!best || score > best.score)) best = { url, score }
  }
  return (best ?? smallest)?.url ?? null
}

// A legacy `background` attribute (table, td, th, tr, body) as the URL a style can carry unquoted:
// one with no space, quote, bracket or backslash, so it can't leave its url().
export const BACKGROUND_ELEMENTS = new Set(['body', 'table', 'td', 'th', 'tr'])
export function backgroundAttributeUrl(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim()
  return trimmed && trimmed.length <= REMOTE_URL_LENGTH && /^[^\s"'()\\]+$/.test(trimmed)
    ? trimmed
    : null
}

// One url(…) in style text: where it starts and ends, and its value as CSS reads it (quotes
// removed, escapes resolved, trimmed). One pass, linear in the text: a quoted value ends at its
// closing quote, an unquoted one at the first ")"; one with no end stops the scan.
export type StyleUrl = { start: number; end: number; value: string }
export function styleUrls(text: string, limit = 2000): StyleUrl[] {
  const found: StyleUrl[] = []
  const lower = text.toLowerCase()
  for (
    let at = lower.indexOf('url(', 0);
    at >= 0 && found.length < limit;
    at = lower.indexOf('url(', at + 4)
  ) {
    // "url(" inside a longer name (my-url() isn't a url).
    if (at > 0 && /[\w-]/.test(text[at - 1]!)) continue
    let index = at + 4
    while (index < text.length && /\s/.test(text[index]!)) index++
    const quote = text[index]
    let value = ''
    if (quote === '"' || quote === "'") {
      index++
      let closed = false
      while (index < text.length) {
        const char = text[index]!
        if (char === quote) {
          closed = true
          index++
          break
        }
        if (char === '\\' && index + 1 < text.length) {
          const escape = /^[0-9a-f]{1,6}\s?/i.exec(text.slice(index + 1, index + 8))
          if (escape) {
            const code = Number.parseInt(escape[0].trim(), 16)
            value +=
              code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
                ? String.fromCodePoint(code)
                : '�'
            index += 1 + escape[0].length
          } else {
            if (text[index + 1] !== '\n') value += text[index + 1]
            index += 2
          }
          continue
        }
        if (char === '\n') break
        value += char
        index++
      }
      if (!closed) break
      while (index < text.length && /\s/.test(text[index]!)) index++
      if (text[index] !== ')') {
        // Not a url() CSS can read; skip past it.
        const close = text.indexOf(')', index)
        if (close < 0) break
        at = close - 3
        continue
      }
    } else {
      const close = text.indexOf(')', index)
      if (close < 0) break
      value = text.slice(index, close)
      index = close
      if (/["'(\s]/.test(value.trim())) {
        at = close - 3
        continue
      }
    }
    found.push({ start: at, end: index + 1, value: value.trim() })
    at = index - 3
  }
  return found
}
