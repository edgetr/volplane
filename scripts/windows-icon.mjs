// Writes build/windows/icon.ico, Windows' app, installer and tray icon, from build/Volplane.icon, and its sizes of 48
// and under from build/Volplane-small.icon, whose heavier lines hold at the tray's 16 px.
// Each size is rendered by Icon Composer's ictool (Xcode 27 or later, so on a Mac) in the macOS 27 look and stored as
// PNG inside the .ico, as Windows reads it from Vista on. ictool writes 16 bits per channel, which
// Windows' icon loader doesn't take, so each is rewritten with 8.
//   node scripts/windows-icon.mjs
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { deflateSync, inflateSync } from 'node:zlib'
import { join } from 'node:path'

// An RGBA or RGB PNG of 8 or 16 bits per channel as RGBA with 8, unfiltered and recompressed.
function png8(source) {
  const chunks = []
  for (let at = 8; at < source.length; ) {
    const length = source.readUInt32BE(at)
    chunks.push({ type: source.toString('ascii', at + 4, at + 8), data: source.subarray(at + 8, at + 8 + length) })
    at += 12 + length
  }
  const header = chunks.find((chunk) => chunk.type === 'IHDR').data
  const width = header.readUInt32BE(0), height = header.readUInt32BE(4), depth = header[8], color = header[9]
  if (header[12] !== 0 || ![2, 6].includes(color) || ![8, 16].includes(depth)) throw new Error('Unexpected PNG from ictool')
  const channels = color === 6 ? 4 : 3, bytes = (channels * depth) / 8, stride = width * bytes
  const raw = inflateSync(Buffer.concat(chunks.filter((chunk) => chunk.type === 'IDAT').map((chunk) => chunk.data)))
  const rows = []
  let previous = Buffer.alloc(stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)))
    for (let x = 0; x < stride; x++) {
      const left = x >= bytes ? line[x - bytes] : 0, up = previous[x], corner = x >= bytes ? previous[x - bytes] : 0
      const p = left + up - corner, pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - corner)
      const predictor = [0, left, up, (left + up) >> 1, pa <= pb && pa <= pc ? left : pb <= pc ? up : corner][filter]
      line[x] = (line[x] + predictor) & 0xff
    }
    rows.push(line)
    previous = line
  }
  const out = Buffer.alloc(height * (width * 4 + 1))
  rows.forEach((line, y) => {
    for (let x = 0; x < width; x++)
      for (let c = 0; c < 4; c++)
        out[y * (width * 4 + 1) + 1 + x * 4 + c] = c < channels ? line[(x * channels + c) * (depth / 8)] : 255
  })
  const chunk = (type, data) => {
    const length = Buffer.alloc(4), body = Buffer.concat([Buffer.from(type, 'ascii'), data]), crc = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([source.subarray(0, 8), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(out, { level: 9 })), chunk('IEND', Buffer.alloc(0))])
}
function crc32(data) {
  let crc = ~0
  for (const byte of data) {
    crc ^= byte
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
  }
  return ~crc >>> 0
}

const ictool = '/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool'
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
const scratch = mkdtempSync(join(tmpdir(), 'volplane-icon-'))
try {
  const images = sizes.map((size) => {
    const file = join(scratch, `${size}.png`)
    execFileSync(ictool, [size <= 48 ? 'build/Volplane-small.icon' : 'build/Volplane.icon', '--export-image', '--output-file', file, '--platform', 'macOS', '--rendition', 'Default', '--width', String(size), '--height', String(size), '--scale', '1', '--design-generation', '27'])
    return { size, data: png8(readFileSync(file)) }
  })
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  let offset = 6 + 16 * images.length
  const entries = images.map(({ size, data }) => {
    const entry = Buffer.alloc(16)
    entry.writeUInt8(size >= 256 ? 0 : size, 0)
    entry.writeUInt8(size >= 256 ? 0 : size, 1)
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(data.length, 8)
    entry.writeUInt32LE(offset, 12)
    offset += data.length
    return entry
  })
  writeFileSync('build/windows/icon.ico', Buffer.concat([header, ...entries, ...images.map((image) => image.data)]))
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
