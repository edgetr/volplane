import { detectExtension, parseHeaderValue } from 'nodemailer/lib/mime-funcs'
import { decodeWords, mayEncode } from '../../shared/text'

// An attached message Gmail didn't expand (a base64 .eml), read from its bytes into the part tree
// Gmail gives an expanded one, so the reader applies the same rules to it (the preferred
// alternative, body text or named file, Content-ID scopes): each entity with its headers as
// written, its type and file name, and its bytes with the transfer encoding removed; a multipart
// holds its parts in order. Ids continue the attached message's own (`id`): `${id}.0` is its root,
// `${id}.0.0` and `${id}.0.1` the root's parts, and so on. A message attached inside it stays one
// part with its bytes, which the caller reads in turn within its own allowance.
//
// The bytes are untrusted and read synchronously in main, so the reading is bounded and linear in
// them, however they nest (the caller reads at most 5 MB of attached messages per message): one
// pass over the lines, at most 1,000 entities, multiparts nested 16 deep, ids an attachment can
// carry (128 characters), 200 header fields from the first 256 KB of an entity's header block, and
// structured fields of 16 KB. A multipart past these keeps only the parts that fit. A multipart
// without a boundary RFC 2046 allows (1 to 70 characters) is read as plain text, as RFC 2045 reads
// a type it can't use. Any input gives a tree or null and never throws; null when the bytes don't
// start with a header.
export type MimePart = {
  partId: string
  mimeType: string
  filename: string
  headers: { name: string; value: string }[]
  body: { data?: string; size: number }
  parts?: MimePart[]
}

const MAX_PARTS = 1000
const MAX_DEPTH = 16
const MAX_ID = 128
const MAX_HEADERS = 200
const MAX_HEAD = 256 * 1024
const MAX_FIELD = 16 * 1024
const MAX_BOUNDARY = 70
const TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/

// An entity being read: its part (filled in once its header block ends), where it starts, its
// nesting, and where its body starts (-1 while its header block is still being read).
type Entity = { part: MimePart; start: number; depth: number; body: number; encoding: string }
// A multipart whose body is being read: the delimiter it is split at (its boundary without trailing
// spaces), the type its parts take when they don't say, where its current part starts (-1 in the
// preamble), and whether it takes no more parts.
type Frame = { part: MimePart; boundary: string; depth: number; implied: string; open: number; full: boolean }

export function embeddedParts(bytes: Buffer, id: string): MimePart | null {
  const text = bytes.toString('latin1')
  let start = 0
  while (text[start] === '\r' || text[start] === '\n') start++
  const root = `${id}.0`
  if (root.length > MAX_ID) return null
  let budget = MAX_PARTS - 1
  const tree: MimePart = { partId: root, mimeType: 'text/plain', filename: '', headers: [], body: { size: 0 } }
  // The multiparts open around the line being read, outermost first, and the entity being read in
  // the innermost one's current part (none in a preamble or epilogue, or past the limits).
  const frames: Frame[] = []
  let entity: Entity | null = { part: tree, start, depth: 0, body: -1, encoding: '' }

  // The entity's header block ends at `head` and its body starts at `body`: its fields, type and
  // name. A multipart opens a frame for its parts (none 16 deep: it stays one part with no parts);
  // anything else is read on as a leaf.
  const headed = (current: Entity, head: number, body: number): Entity | null => {
    const part = current.part
    part.headers = parseHeaders(bytes.subarray(current.start, Math.min(head, current.start + MAX_HEAD)))
    const header = (name: string) => part.headers.find((field) => field.name.toLowerCase() === name)?.value
    const type = structured(header('content-type'))
    if (type.value.length <= 200 && TYPE.test(type.value)) part.mimeType = type.value
    const named = structured(header('content-disposition')).params.filename ?? type.params.name ?? ''
    part.filename = (mayEncode(named) ? (decodeWords(named) ?? named) : named).slice(0, 1024)
    if (part.mimeType.startsWith('multipart/')) {
      const written = type.params.boundary ?? ''
      const boundary = written.replace(/[ \t]+$/, '')
      if (boundary && written.length <= MAX_BOUNDARY && !/[\u0000-\u001f\u007f]/.test(written)) {
        part.parts = []
        if (current.depth < MAX_DEPTH) {
          const implied = part.mimeType === 'multipart/digest' ? 'message/rfc822' : 'text/plain'
          frames.push({ part, boundary, depth: current.depth, implied, open: -1, full: false })
        }
        return null
      }
      part.mimeType = 'text/plain'
    }
    current.body = body
    current.encoding = uncomment(header('content-transfer-encoding')?.slice(0, MAX_FIELD) ?? '').trim().toLowerCase()
    return current
  }
  // The entity ends at `end`: one whose header block never ended is all header; a leaf takes the
  // bytes of its body with the transfer encoding removed.
  const finish = (current: Entity, end: number) => {
    current.start = Math.min(current.start, end)
    const leaf = current.body < 0 ? headed(current, end, end) : current
    if (!leaf) return
    const raw = bytes.subarray(Math.min(leaf.body, end), end)
    const data =
      leaf.encoding === 'base64'
        ? Buffer.from(raw.toString('latin1'), 'base64')
        : leaf.encoding === 'quoted-printable'
          ? quotedPrintable(raw)
          : raw
    leaf.part.body = { data: data.toString('base64url'), size: data.length }
  }
  // The next part of a multipart, from `from`; none past the limits, which also end its parts.
  const section = (frame: Frame, from: number): Entity | null => {
    const partId = `${frame.part.partId}.${frame.part.parts!.length}`
    if (frame.full || partId.length > MAX_ID || budget <= 0) {
      frame.full = true
      return null
    }
    budget--
    const part: MimePart = { partId, mimeType: frame.implied, filename: '', headers: [], body: { size: 0 } }
    frame.part.parts!.push(part)
    return { part, start: from, depth: frame.depth + 1, body: -1, encoding: '' }
  }
  // Which open multipart a line from `line` to `stop` delimits (RFC 2046): "--", a boundary, "--"
  // after it on the last, then only spaces or tabs. The outermost wins, as it ends everything in it.
  const delimits = (line: number, stop: number) => {
    let end = stop
    if (end > line && text[end - 1] === '\r') end--
    while (end > line + 2 && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--
    if (end - line - 2 > MAX_BOUNDARY + 2) return null
    const key = text.slice(line + 2, end)
    for (let index = 0; index < frames.length; index++) {
      const boundary = frames[index]!.boundary
      if (key === boundary) return { index, closing: false }
      if (key.length === boundary.length + 2 && key.startsWith(boundary) && key.endsWith('--'))
        return { index, closing: true }
    }
    return null
  }

  // Each line once: every line of a header block, and elsewhere only lines that start with "--",
  // found by a native search. The line break before a delimiter belongs to it.
  for (let line = start; line < text.length; ) {
    const reading = entity !== null && entity.body < 0
    if (!reading && !frames.length) break
    if (!reading && !text.startsWith('--', line)) {
      const next = text.indexOf('\n--', line)
      if (next < 0) break
      line = next + 1
    }
    const found = text.indexOf('\n', line)
    const stop = found < 0 ? text.length : found
    const delimiter = text.startsWith('--', line) ? delimits(line, stop) : null
    if (delimiter) {
      const frame = frames[delimiter.index]!
      if (frame.open >= 0) {
        let close = line
        if (close > frame.open && text[close - 1] === '\n') close--
        if (close > frame.open && text[close - 1] === '\r') close--
        if (entity) finish(entity, close)
      }
      entity = null
      frames.length = delimiter.closing ? delimiter.index : delimiter.index + 1
      if (!delimiter.closing) {
        frame.open = Math.min(text.length, stop + 1)
        entity = section(frame, frame.open)
      }
    } else if (reading && (stop === line || (stop === line + 1 && text[line] === '\r')))
      entity = headed(entity!, line, Math.min(text.length, stop + 1))
    line = stop + 1
  }
  if (entity) finish(entity, text.length)
  return tree.headers.length ? tree : null
}

// A structured header value without its RFC 5322 comments: each "(...)" outside a quoted string,
// nested and with quoted pairs, becomes a space, also right after a type or a parameter's unquoted
// value ("boundary=b(comment)" is the boundary "b"). Only a file name's unquoted value (filename or
// name, RFC 2231 sections too) keeps a parenthesis that follows its characters ("report(1).pdf",
// as some mailers write names). An unclosed comment runs to the end of the value, as an unclosed
// quoted string does. One pass over the value.
const FILE_PARAMETER = /^\s*(?:file)?name(?:\*\d*)?\*?\s*$/i
export function uncomment(value: string) {
  if (!value.includes('(')) return value
  let out = ''
  let depth = 0,
    quoted = false,
    escaped = false,
    // Where the value is: the type before any ";", a parameter's name, or its value.
    section: 'type' | 'name' | 'value' = 'type',
    // The name of the parameter being read, and whether it is a file name.
    name = '',
    file = false,
    // Whether the character before is part of a file name's unquoted value.
    token = false
  for (const char of value) {
    if (depth) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '(') depth++
      else if (char === ')') depth--
      continue
    }
    if (quoted) {
      out += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
      continue
    }
    if (char === '(' && !token) {
      depth = 1
      out += ' '
      continue
    }
    out += char
    if (char === '"') quoted = true
    else if (char === ';') {
      section = 'name'
      name = ''
      file = false
    } else if (char === '=' && section === 'name') {
      section = 'value'
      file = name.length <= 64 && FILE_PARAMETER.test(name)
    } else {
      if (section === 'name' && name.length <= 64) name += char
      token = file && section === 'value' && char !== ' ' && char !== '\t' && char !== '\r' && char !== '\n'
      continue
    }
    token = false
  }
  return out
}

// A structured field's value, lowercased and trimmed, and its parameters (RFC 2045, RFC 2231),
// comments removed. One longer than any real header holds is read as absent.
function structured(value: string | undefined) {
  if (!value || value.length > MAX_FIELD) return { value: '', params: {} as Record<string, string> }
  const parsed = parseHeaderValue(uncomment(value))
  return { value: parsed.value.trim().toLowerCase(), params: parsed.params }
}
// One parameter of a structured field, read as above ("charset" of "text/plain;
// charset=iso-8859-9(Turkish)" is "iso-8859-9"); undefined without it.
export function parameter(value: string | undefined, name: string): string | undefined {
  return structured(value).params[name]?.trim() || undefined
}

// A file name for a part that has none, from its type: "attachment.pdf", "attachment.bin".
const EXTENSIONS: Record<string, string> = {
  'application/octet-stream': 'bin',
  'image/jpeg': 'jpg',
  'audio/mpeg': 'mp3',
  'message/rfc822': 'eml',
  'text/calendar': 'ics'
}
export function typedName(mimeType: string) {
  const type = mimeType.trim().toLowerCase()
  const extension = Object.hasOwn(EXTENSIONS, type)
    ? EXTENSIONS[type]!
    : type.length <= 200 && TYPE.test(type)
      ? detectExtension(type)
      : 'bin'
  return `attachment.${/^[a-z0-9]{1,10}$/.test(extension) ? extension : 'bin'}`
}

// Header fields as written: folded lines joined, values trimmed, in UTF-8 when the bytes are
// (as Gmail reads raw 8-bit headers) and Windows-1252 otherwise. At most 200 fields.
function parseHeaders(block: Buffer) {
  let value: string
  try {
    value = new TextDecoder('utf-8', { fatal: true }).decode(block)
  } catch {
    value = new TextDecoder('windows-1252').decode(block)
  }
  const fields: { name: string; value: string }[] = []
  let current: { name: string; value: string } | null = null
  for (const line of value.split(/\r?\n/)) {
    if (line[0] === ' ' || line[0] === '\t') {
      if (current) current.value += line
      continue
    }
    if (current) fields.push({ name: current.name, value: current.value.trim() })
    current = null
    if (fields.length >= MAX_HEADERS) break
    const colon = line.indexOf(':')
    const name = colon > 0 ? line.slice(0, colon).trim() : ''
    if (/^[!-9;-~]+$/.test(name)) current = { name, value: line.slice(colon + 1) }
  }
  if (current && fields.length < MAX_HEADERS)
    fields.push({ name: current.name, value: current.value.trim() })
  return fields
}

// Quoted-printable (RFC 2045): "=XX" is a byte, "=" at a line's end (spaces may follow) a soft
// line break; anything else stays as written.
function quotedPrintable(raw: Buffer) {
  const out = Buffer.alloc(raw.length)
  let length = 0
  const hex = (byte: number | undefined) =>
    byte === undefined
      ? -1
      : byte >= 48 && byte <= 57
        ? byte - 48
        : byte >= 65 && byte <= 70
          ? byte - 55
          : byte >= 97 && byte <= 102
            ? byte - 87
            : -1
  for (let at = 0; at < raw.length; at++) {
    const byte = raw[at]!
    if (byte === 61) {
      const high = hex(raw[at + 1]),
        low = hex(raw[at + 2])
      if (high >= 0 && low >= 0) {
        out[length++] = high * 16 + low
        at += 2
        continue
      }
      let next = at + 1
      while (raw[next] === 32 || raw[next] === 9) next++
      if (raw[next] === 10 || next === raw.length) {
        at = next
        continue
      }
      if (raw[next] === 13 && raw[next + 1] === 10) {
        at = next + 1
        continue
      }
    }
    out[length++] = byte
  }
  return out.subarray(0, length)
}
