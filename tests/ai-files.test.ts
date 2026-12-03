// @vitest-environment node
import { expect, it } from 'vitest'
import { adapters } from '../src/main/ai/providers'
import { attachmentForAi, attachmentKind, AI_FILES, codePageCharset, decodeText, legacyCharset } from '../src/main/ai/tools'
import { contextScale, fileInputs, type AiModel } from '../src/shared/ai'
import type { AiFetch } from '../src/main/ai/errors'
import type { AiTurn } from '../src/main/ai/sse'

// Files from the mail go to each provider whole, in its own shape: Claude's image and document
// blocks, OpenAI's input image and file, chat completions' image URL and file.
const signal = () => new AbortController().signal
const output = () => ({ text: () => {}, reasoning: () => {} })
async function body(provider: 'openai' | 'anthropic' | 'openrouter', model: string, models: AiModel[], input: AiTurn[]) {
  let sent: Record<string, unknown> | null = null
  const request = (async (_url: Parameters<AiFetch>[0], init?: RequestInit) => {
    sent = JSON.parse(String(init?.body)) as Record<string, unknown>
    return new Response(JSON.stringify({ error: { message: 'stop here' } }), { status: 400, headers: { 'Content-Type': 'application/json' } })
  }) as AiFetch
  await adapters[provider].stream('sk-x', model, models, 'default', 'rules', input, signal(), output(), request).catch(() => {})
  return sent!
}
const pdf = { name: 'invoice.pdf', mimeType: 'application/pdf', data: Buffer.from('%PDF-1.7').toString('base64') }
const png = { name: 'photo.png', mimeType: 'image/png', data: 'iVBORw0KGgo=' }
const turns: AiTurn[] = [
  { role: 'user', content: 'Summarize.', files: [pdf, png] },
  { role: 'assistant', content: '', calls: [{ id: 'call_1', name: 'read_attachment', arguments: '{}' }] },
  { role: 'tool', results: [{ id: 'call_1', name: 'read_attachment', content: 'Result', files: [png] }] }
]

it('Claude gets files as image and document blocks, before the words, and inside a tool result', async () => {
  const sent = await body('anthropic', 'claude-haiku-5-5', [], turns)
  const messages = sent.messages as { role: string; content: Record<string, unknown>[] }[]
  expect(messages[0]!.content.map((block) => block.type)).toEqual(['document', 'image', 'text'])
  expect(messages[0]!.content[0]).toMatchObject({ source: { type: 'base64', media_type: 'application/pdf', data: pdf.data }, title: 'invoice.pdf' })
  expect(messages[0]!.content[1]).toMatchObject({ source: { type: 'base64', media_type: 'image/png', data: png.data } })
  const result = messages[2]!.content[0] as { type: string; content: Record<string, unknown>[] }
  expect(result.type).toBe('tool_result')
  expect(result.content.map((block) => block.type)).toEqual(['text', 'image'])
})

it('OpenAI gets input files and images, and a tool’s files right after its output', async () => {
  const sent = await body('openai', 'gpt-6.1-mini', [], turns)
  const input = sent.input as Record<string, unknown>[]
  expect(input[0]).toEqual({
    role: 'user',
    content: [
      { type: 'input_file', filename: 'invoice.pdf', file_data: `data:application/pdf;base64,${pdf.data}` },
      { type: 'input_image', image_url: `data:image/png;base64,${png.data}` },
      { type: 'input_text', text: 'Summarize.' }
    ]
  })
  const output = input.findIndex((item) => item.type === 'function_call_output')
  expect(input[output]).toEqual({ type: 'function_call_output', call_id: 'call_1', output: 'Result' })
  expect(input[output + 1]).toMatchObject({ role: 'user', content: [{ type: 'input_text' }, { type: 'input_image' }] })
})

it('OpenRouter reads a PDF natively only on a model that lists files, and never through paid OCR', async () => {
  const native = await body('openrouter', 'vendor/model', [{ slug: 'vendor/model', name: 'Model', files: ['image', 'pdf'] }], [turns[0]!])
  expect(native.plugins).toEqual([{ id: 'file-parser', pdf: { engine: 'native' } }])
  const parsed = await body('openrouter', 'vendor/other', [{ slug: 'vendor/other', name: 'Other', files: ['image'] }], [turns[0]!])
  expect(parsed.plugins).toEqual([{ id: 'file-parser', pdf: { engine: 'cloudflare-ai' } }])
  const words = await body('openrouter', 'vendor/other', [], [{ role: 'user', content: 'Hi' }])
  expect(words.plugins).toBeUndefined()
})

it('reads an attachment by what its bytes are: images and PDFs whole, text as text, the rest not', () => {
  const both = { image: true, pdf: true }
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
  expect(attachmentForAi({ filename: 'a.png', mimeType: 'image/png', size: 9 }, png, both)).toEqual({ file: { name: 'a.png', mimeType: 'image/png', data: png.toString('base64') } })
  // A type that lies about the bytes is read by the bytes.
  expect(attachmentForAi({ filename: 'scan', mimeType: 'application/octet-stream', size: 8 }, Buffer.from('%PDF-1.4'), both)).toMatchObject({ file: { mimeType: 'application/pdf' } })
  expect(attachmentForAi({ filename: 'fake.png', mimeType: 'image/png', size: 4 }, Buffer.from('text'), both)).toMatchObject({ error: expect.stringContaining("can't be read") })
  expect(attachmentForAi({ filename: 'notes.csv', mimeType: 'application/octet-stream', size: 5 }, Buffer.from('a,b\n1'), both)).toEqual({ text: 'a,b\n1', partial: false })
  expect(attachmentForAi({ filename: 'a.png', mimeType: 'image/png', size: 9 }, png, { image: false, pdf: true })).toMatchObject({ error: expect.stringContaining("can't read images") })
  const large = Buffer.concat([png, Buffer.alloc(AI_FILES.image)])
  expect(attachmentForAi({ filename: 'big.png', mimeType: 'image/png', size: large.length }, large, both)).toMatchObject({ error: expect.stringContaining('3.75 MB') })
  // A zip named .txt: its NUL bytes give it away.
  expect(attachmentForAi({ filename: 'x.txt', mimeType: 'text/plain', size: 12 }, Buffer.from([0x50, 0x4b, 3, 4, 20, 0, 0, 0, 8, 0, 0, 0]), both)).toMatchObject({ error: expect.stringContaining('not readable text') })
})

it('what a model reads and how much mail it takes come from the provider’s own list', () => {
  expect(fileInputs('anthropic', undefined)).toEqual({ image: true, pdf: true })
  expect(fileInputs('anthropic', { slug: 'x', name: 'x', files: ['image'] })).toEqual({ image: true, pdf: false })
  expect(fileInputs('openrouter', undefined)).toEqual({ image: false, pdf: true })
  expect(fileInputs('openrouter', { slug: 'x', name: 'x', files: ['image'] })).toEqual({ image: true, pdf: true })
  expect(contextScale('openrouter', { slug: 'x', name: 'x', context: 32000 })).toBe(1)
  expect(contextScale('anthropic', { slug: 'x', name: 'x', context: 1000000 })).toBe(4)
  expect(contextScale('anthropic', { slug: 'x', name: 'x', context: 200000 })).toBe(1.5)
  expect(contextScale('openai', undefined)).toBe(1.5)
})

it('reads a text export in its own encoding: a byte-order mark, a declared charset, else UTF-8, else Windows-1252', () => {
  const words = 'Gökay, Şişli, İzmir, €12'
  // Excel's Unicode Text is UTF-16 with a byte-order mark.
  expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(words, 'utf16le')]), 'text/plain')).toBe(words)
  expect(decodeText(Buffer.from(words, 'utf8'), 'text/csv')).toBe(words)
  // An older Windows CSV: not UTF-8, so read as Windows-1252, never with replacement characters.
  expect(decodeText(Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x2c, 0x80, 0x35]), 'text/csv')).toBe('Café,€5')
  expect(decodeText(Buffer.from([0xfe, 0xf0, 0xfd]), 'text/csv; charset=windows-1254')).toBe('şğı')
  // With no charset, an 8-bit file is read in this computer's legacy code page: never guessed from
  // its letters, so Icelandic names stay Icelandic on a Western computer, and Turkish reads as
  // Turkish on a Turkish one.
  const icelandic = Buffer.from('Þórður,Guðrún,Guðmundur,Þorsteinn', 'latin1')
  expect(decodeText(icelandic, 'text/csv')).toBe('Þórður,Guðrún,Guðmundur,Þorsteinn')
  expect(decodeText(Buffer.from([0xdd, 0x73, 0x74, 0x61, 0x6e, 0x62, 0x75, 0x6c, 0x2c, 0xde, 0x69, 0xfe, 0x6c, 0x69]), 'text/csv', false, 'windows-1254')).toBe('İstanbul,Şişli')
  expect(decodeText(icelandic, 'text/csv', false, 'windows-1252')).toBe('Þórður,Guðrún,Guðmundur,Þorsteinn')
  // A cut Volplane made through a character at the end is no reason to give up on UTF-8, but a
  // whole file ending in an 8-bit letter is no cut UTF-8.
  expect(decodeText(Buffer.from('Gö', 'utf8').subarray(0, 2), 'text/plain', true)).toBe('G')
  expect(decodeText(Buffer.from([0x43, 0x61, 0x66, 0xe9]), 'text/csv')).toBe('Café')
  expect(decodeText(Buffer.from([0x50, 0, 0, 0, 0, 0x4b, 0, 0]), 'text/plain')).toBeNull()
  // Past what is read of one text file, the read says it is partial.
  const long = Buffer.alloc(AI_FILES.text + 10, 0x61)
  expect(attachmentForAi({ filename: 'log.txt', mimeType: 'text/plain', size: long.length }, long, { image: true, pdf: true })).toMatchObject({ partial: true })
})

it('tells what an attachment probably is before downloading it', () => {
  expect(attachmentKind({ filename: 'scan.PDF', mimeType: 'application/octet-stream' })).toBe('pdf')
  expect(attachmentKind({ filename: 'photo.jpeg', mimeType: 'application/octet-stream' })).toBe('image')
  expect(attachmentKind({ filename: 'export.csv', mimeType: 'application/vnd.ms-excel' })).toBe('text')
  expect(attachmentKind({ filename: 'deck.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' })).toBe('other')
})

it('takes the legacy code page from the system language, else its region, as Windows does', () => {
  expect(legacyCharset('tr-TR', 'TR')).toBe('windows-1254')
  // An English system in Turkey, as the owner's Mac reports itself.
  expect(legacyCharset('en-TR', 'TR')).toBe('windows-1254')
  expect(legacyCharset('pl', 'PL')).toBe('windows-1250')
  expect(legacyCharset('ru-RU')).toBe('windows-1251')
  expect(legacyCharset('en-US', 'US')).toBe('windows-1252')
  expect(legacyCharset('is-IS', 'IS')).toBe('windows-1252')
  // The script the locale names decides first: Serbian in Latin letters writes 1250, in Cyrillic 1251.
  expect(legacyCharset('sr-Latn-RS', 'RS')).toBe('windows-1250')
  expect(legacyCharset('sr_Cyrl_RS', 'RS')).toBe('windows-1251')
  expect(legacyCharset('az-Latn-AZ', 'AZ')).toBe('windows-1254')
  expect(decodeText(Buffer.from([0x4d, 0x69, 0x6c, 0x6f, 0x9a]), 'text/csv', false, legacyCharset('sr-Latn-RS', 'RS'))).toBe('Miloš')
})

it('names Windows\' system code page as the decoder knows it, and nothing for UTF-8', () => {
  // An English Windows with the Turkish system locale: Electron reports en-US, the system writes 1254.
  expect(codePageCharset('1254')).toBe('windows-1254')
  expect(codePageCharset('1252')).toBe('windows-1252')
  expect(codePageCharset('932')).toBe('shift_jis')
  expect(codePageCharset('65001')).toBeNull()
  expect(codePageCharset(undefined)).toBeNull()
  expect(new TextDecoder(codePageCharset('1254')!).decode(Buffer.from([0xde, 0xfe, 0xf0]))).toBe('Şşğ')
})
