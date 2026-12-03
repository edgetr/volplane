import { nativeImage } from 'electron'

// A photo for an account mark: centre-cropped to a square, 128px at most, as a JPEG data URL, or as
// a PNG when it has transparency. Null when the bytes are no image Electron decodes.
export const PHOTO_SIZE = 128

export function squarePhoto(bytes: Buffer): string | null {
  const source = nativeImage.createFromBuffer(bytes)
  if (source.isEmpty()) return null
  const { width, height } = source.getSize()
  const side = Math.min(width, height)
  if (side < 1) return null
  const square = source.crop({ x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2), width: side, height: side })
  const size = Math.min(side, PHOTO_SIZE)
  const image = size === side ? square : square.resize({ width: size, height: size, quality: 'best' })
  const pixels = image.toBitmap()
  let opaque = true
  // BGRA or RGBA: the alpha byte is the fourth either way.
  for (let at = 3; at < pixels.length; at += 4)
    if (pixels[at] !== 255) { opaque = false; break }
  const encoded = opaque ? image.toJPEG(90) : image.toPNG()
  return encoded.length ? `data:image/${opaque ? 'jpeg' : 'png'};base64,${encoded.toString('base64')}` : null
}
