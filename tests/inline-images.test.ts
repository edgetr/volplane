// @vitest-environment node
// Supplemental: synthetic image headers in the forms mail carries inline images in. No real images.
import { expect, it, vi } from 'vitest'
vi.mock('electron', () => ({}))
import { darkOnClearPixels, imageSize, imageType, pngMayBeTransparent, previewBytes } from '../src/main/mail/attachments'

const png = (width: number, height: number) => {
  const bytes = Buffer.alloc(33)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}
// A JPEG whose Exif says to turn it a quarter (orientation 6), then its 200 × 100 frame header.
const jpeg = (orientation: number) => {
  const tiff = Buffer.alloc(26)
  tiff.write('II', 0, 'ascii')
  tiff.writeUInt16LE(42, 2)
  tiff.writeUInt32LE(8, 4)
  tiff.writeUInt16LE(1, 8)
  tiff.writeUInt16LE(0x0112, 10)
  tiff.writeUInt16LE(3, 12)
  tiff.writeUInt32LE(1, 14)
  tiff.writeUInt16LE(orientation, 18)
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 34]), Buffer.from('Exif\0\0', 'latin1'), tiff])
  const sof = Buffer.from([0xff, 0xc0, 0, 17, 8, 0, 100, 0, 200, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1])
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof, Buffer.from([0xff, 0xd9])])
}

it('knows an image by its bytes, whatever type the part declares', () => {
  expect(imageType(png(1, 1), 'application/octet-stream')).toBe('image/png')
  expect(imageType(jpeg(1), 'image/jpg')).toBe('image/jpeg')
  expect(imageType(jpeg(1), 'image/pjpeg')).toBe('image/jpeg')
  expect(imageType(Buffer.from('GIF89a\x10\x00\x20\x00', 'latin1'))).toBe('image/gif')
  expect(imageType(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('image/svg+xml')
  expect(imageType(Buffer.from('<html><svg></svg></html>'))).toBeNull()
  expect(imageType(Buffer.from('%PDF-1.7'), 'image/png')).toBeNull()
})

it('reads the size an image lays out at from its header', () => {
  expect(imageSize(png(640, 480), 'image/png')).toEqual({ width: 640, height: 480 })
  expect(imageSize(Buffer.from('GIF89a\x10\x00\x20\x00', 'latin1'), 'image/gif')).toEqual({ width: 16, height: 32 })
  expect(imageSize(jpeg(1), 'image/jpeg')).toEqual({ width: 200, height: 100 })
  expect(imageSize(jpeg(6), 'image/jpeg')).toEqual({ width: 100, height: 200 })
  const webp = Buffer.alloc(30)
  webp.write('RIFF', 0, 'ascii')
  webp.write('WEBPVP8X', 8, 'ascii')
  webp.writeUIntLE(599, 24, 3)
  webp.writeUIntLE(299, 27, 3)
  expect(imageSize(webp, 'image/webp')).toEqual({ width: 600, height: 300 })
  expect(imageSize(Buffer.from('<svg width="120px" height="40" xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml')).toEqual({ width: 120, height: 40 })
  expect(imageSize(Buffer.from('<svg viewBox="0 0 10 10"/>'), 'image/svg+xml')).toBeNull()
  expect(imageSize(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')).toBeNull()
})

it('previews an octet-stream image as an image, with its size', () => {
  const preview = previewBytes(png(20, 10), 'application/octet-stream')
  expect(preview).toMatchObject({ kind: 'image', mimeType: 'image/png', width: 20, height: 10 })
  expect(previewBytes(Buffer.from('notes'), 'TEXT/PLAIN')).toEqual({ kind: 'text', content: 'notes' })
})

it('finds an SVG root after any number of comments in time linear in the header', () => {
  const timed = <T,>(task: () => T) => {
    const started = performance.now()
    const value = task()
    expect(performance.now() - started).toBeLessThan(400)
    return value
  }
  // Comments that never reach a root, which a backtracking pattern took exponential time on.
  expect(timed(() => imageType(Buffer.from(`${'<!--a-->'.repeat(250)}x`), 'application/octet-stream'))).toBeNull()
  expect(timed(() => imageType(Buffer.from(`${'<!-- --> '.repeat(220)}<svg`)))).toBeNull()
  expect(timed(() => imageType(Buffer.from(`${'<!--a-->\n'.repeat(200)}<svg xmlns="http://www.w3.org/2000/svg"/>`)))).toBe('image/svg+xml')
  expect(
    imageType(Buffer.from('﻿<?xml version="1.0"?>\n<!-- one -->\n<!-- two -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg\nwidth="1"/>'))
  ).toBe('image/svg+xml')
  // The same written as no XML parser reads it (a declaration in capitals after a space, a
  // doctype cut short) is no image: only an SVG read as Chromium reads it is checked and shown.
  expect(imageType(Buffer.from('﻿ <?XML version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN">\n<SVG\nwidth="1">'))).toBeNull()
  // A comment ends at its first "-->", as XML reads it; one left open is no root.
  expect(imageType(Buffer.from('<!-- a --> b --> <svg>'))).toBeNull()
  expect(imageType(Buffer.from('<!-- open <svg>'))).toBeNull()
  expect(imageType(Buffer.from('<?xml version="1.0" <svg>'))).toBeNull()
  // A root tag that never closes, or long spaces in a length, are read in linear time.
  expect(timed(() => imageSize(Buffer.from('<svg'.repeat(2000)), 'image/svg+xml'))).toBeNull()
  expect(timed(() => imageSize(Buffer.from(`<svg width="1${' '.repeat(8000)}x" height="2">`), 'image/svg+xml'))).toBeNull()
  expect(imageSize(Buffer.from('<svg width=" 12 px " height=\'3.6\'>'), 'image/svg+xml')).toEqual({ width: 12, height: 4 })
})

it('finds dark marks on a transparent ground, the logos that vanish on a dark page', () => {
  // 10×10, BGRA premultiplied: `clear` transparent pixels, the rest one opaque colour.
  const bitmap = (clear: number, bgr: [number, number, number], alpha = 255) => {
    const data = new Uint8Array(400)
    for (let pixel = 0; pixel < 100; pixel++) {
      if (pixel < clear) continue
      data.set([...bgr.map((value) => Math.round((value * alpha) / 255)), alpha], pixel * 4)
    }
    return data
  }
  expect(darkOnClearPixels(bitmap(50, [20, 20, 20]), 10, 10)).toBe(true)
  // Premultiplied semi-opaque white is not dark.
  expect(darkOnClearPixels(bitmap(50, [255, 255, 255], 220), 10, 10)).toBe(false)
  expect(darkOnClearPixels(bitmap(50, [0, 140, 255]), 10, 10)).toBe(false)
  // No transparency, or almost nothing drawn: not one.
  expect(darkOnClearPixels(bitmap(0, [0, 0, 0]), 10, 10)).toBe(false)
  expect(darkOnClearPixels(bitmap(99, [0, 0, 0]), 10, 10)).toBe(false)
  // RGBA order reads the same.
  expect(darkOnClearPixels(bitmap(50, [10, 10, 10]), 10, 10, 'rgba')).toBe(true)
  expect(darkOnClearPixels(new Uint8Array(4), 10, 10)).toBe(false)
})

it('knows which PNGs can be transparent before decoding them', () => {
  const header = (colorType: number, chunks: string[] = []) => {
    const bytes = Buffer.alloc(33 + chunks.length * 12)
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
    bytes.write('IHDR', 12, 'ascii')
    bytes[25] = colorType
    chunks.forEach((chunk, at) => bytes.write(chunk, 37 + at * 12, 'ascii'))
    return bytes
  }
  expect(pngMayBeTransparent(header(6))).toBe(true)
  expect(pngMayBeTransparent(header(4))).toBe(true)
  expect(pngMayBeTransparent(header(2, ['IDAT']))).toBe(false)
  expect(pngMayBeTransparent(header(3, ['tRNS', 'IDAT']))).toBe(true)
  expect(pngMayBeTransparent(header(3, ['IDAT', 'tRNS']))).toBe(false)
})

it('previews no image whose header claims more pixels than a window should decode', () => {
  // A few kilobytes of PNG claiming 8192×8192.
  const huge = Buffer.concat([png(8192, 8192), Buffer.alloc(8196)])
  expect(previewBytes(huge, 'image/png').kind).toBe('unavailable')
  expect(previewBytes(png(4000, 3000), 'image/png').kind).toBe('image')
  // A raster image whose header gives no size isn't decoded either.
  expect(previewBytes(Buffer.from('89504e470d0a1a0a', 'hex'), 'image/png').kind).toBe('unavailable')
})
