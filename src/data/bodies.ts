import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { hasFiles, type Message } from '../shared/contracts'

// How a message is kept in the cache (schema 20): its small, queried fields in columns of
// `messages`, the rest of its headers as a small JSON `head`, and what can be large (its text, HTML,
// files, invite, forwarded messages, delivery report) as one zstd-compressed JSON `body`, read only
// when the message itself is read. Electron's Node (and the Node tests run under) has zstd; a
// dictionary of the account's own mail (`trainDictionary`) makes each body about a fifth smaller
// again, since mail from one sender repeats the same markup.
export const BODY_LEVEL = 9
// zstd's own recommendation for a dictionary's size, and how much of each sample it takes: the
// start of a body, where a sender's template is.
export const DICTIONARY_SIZE = 112 * 1024
const DICTIONARY_PIECE = 8192
// How many of the account's whole messages a dictionary needs before it is made.
export const DICTIONARY_SAMPLES = 100

const BODY_KEYS = ['text', 'html', 'attachments', 'invite', 'forwarded', 'deliveryReport', 'notice'] as const
const HEAD_KEYS = ['rfcMessageId', 'references', 'inReplyTo', 'preview', 'unsubscribe', 'bulk', 'dmarc'] as const
type BodyFields = Pick<Message, (typeof BODY_KEYS)[number]>
type HeadFields = Pick<Message, (typeof HEAD_KEYS)[number]>

export type MessageColumns = {
  labels: string
  sender: string
  recipients: string
  cc: string | null
  reply_to: string | null
  subject: string
  // 0 whole; 1 list details only, 2 list details of a message that probably carries files.
  partial: number
  files: number
  head: string
  // The body's JSON, uncompressed; null when it is empty (a message only listed).
  body: string | null
}
const pick = <K extends string>(value: Record<string, unknown>, keys: readonly K[]) => {
  const out: Record<string, unknown> = {}
  for (const key of keys) if (value[key] !== undefined) out[key] = value[key]
  return out
}
// Splits a message into its columns. A message only listed has an empty body (no text, HTML or
// files), which is kept as no body at all.
export function messageColumns(message: Message): MessageColumns {
  const body = pick(message, BODY_KEYS) as BodyFields
  const empty =
    !body.text && !body.html && !body.attachments.length && Object.keys(body).length === 3
  return {
    labels: JSON.stringify(message.labels),
    sender: message.from,
    recipients: message.to,
    cc: message.cc ?? null,
    reply_to: message.replyTo ?? null,
    subject: message.subject,
    partial: message.partial ? (message.partial.attachments ? 2 : 1) : 0,
    // As the list shows it: a message only listed (or whose body went) counts by its guess.
    files: Number(hasFiles(message)),
    head: JSON.stringify(pick(message, HEAD_KEYS) as HeadFields),
    body: empty ? null : JSON.stringify(body)
  }
}
export type StoredColumns = Omit<MessageColumns, 'body'> & { id: string; thread_id: string; date: number }
// The message back from its columns and its body's JSON (null: an empty body).
export function columnsMessage(row: StoredColumns, body: string | null): unknown {
  const head = JSON.parse(row.head) as HeadFields
  const fields = (body ? JSON.parse(body) : { text: '', html: '', attachments: [] }) as BodyFields
  return {
    id: row.id,
    threadId: row.thread_id,
    from: row.sender,
    to: row.recipients,
    ...(row.cc === null ? {} : { cc: row.cc }),
    ...(row.reply_to === null ? {} : { replyTo: row.reply_to }),
    ...head,
    subject: row.subject,
    date: row.date,
    labels: JSON.parse(row.labels) as string[],
    ...fields,
    ...(row.partial ? { partial: { attachments: row.partial === 2 } } : {})
  }
}
export function compressBody(json: string, dictionary?: Buffer) {
  return zstdCompressSync(Buffer.from(json), {
    params: { [constants.ZSTD_c_compressionLevel]: BODY_LEVEL },
    ...(dictionary ? { dictionary } : {})
  })
}
export function decompressBody(blob: Buffer, dictionary?: Buffer) {
  return zstdDecompressSync(blob, dictionary ? { dictionary } : {}).toString()
}
// A raw-content dictionary from bodies of the account's own mail: the start of each, until it is
// full. zstd finds a sender's repeated markup in it as it would earlier in the same message.
export function trainDictionary(samples: string[]) {
  const pieces: Buffer[] = []
  let size = 0
  for (const sample of samples) {
    const piece = Buffer.from(sample).subarray(0, DICTIONARY_PIECE)
    if (size + piece.length > DICTIONARY_SIZE) break
    pieces.push(piece)
    size += piece.length
  }
  return Buffer.concat(pieces)
}
// What a message's body is kept as once it ages out of the cache (`evict`): its list details, as
// a read of them from Gmail gives them, with the preview the list shows and whether it has files.
export function evicted(message: Message, snippet: string): Message {
  const kept = { ...message }
  for (const key of BODY_KEYS) delete kept[key]
  return {
    ...kept,
    text: '',
    html: '',
    attachments: [],
    ...(message.preview === undefined && snippet ? { preview: snippet } : {}),
    partial: { attachments: message.partial ? message.partial.attachments : message.attachments.length > 0 }
  }
}
