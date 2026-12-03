// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { access, readFile, stat } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { previewPdf } from '../src/main/mail/attachments'

const thumbnail = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ nativeImage: { createThumbnailFromPath: thumbnail } }))

it('renders only a PDF signature in a private quarantined temporary file and removes it', async () => {
  let input = ''
  thumbnail.mockImplementation(async (path: string) => {
    input = path
    expect((await readFile(path)).toString()).toBe('%PDF-1.7')
    if (process.platform === 'win32') expect(await readFile(`${path}:Zone.Identifier`, 'utf8')).toMatch(/ZoneId=3/)
    else {
      expect((await stat(path)).mode & 0o777).toBe(0o600)
      expect(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path]).toString()).toMatch(/^0081;/)
    }
    return { isEmpty: () => false, toPNG: () => Buffer.from('thumbnail') }
  })
  expect(await previewPdf(Buffer.from('%PDF-1.7'))).toEqual({
    kind: 'pdf',
    content: Buffer.from('thumbnail').toString('base64')
  })
  await expect(access(input)).rejects.toThrow()
  thumbnail.mockClear()
  expect((await previewPdf(Buffer.from('<script>not a PDF</script>'))).kind).toBe('unavailable')
  expect(thumbnail).not.toHaveBeenCalled()
})

it('cleans the temporary input after a native preview failure', async () => {
  let input = ''
  thumbnail.mockImplementation(async (path: string) => {
    input = path
    throw new Error('unreadable')
  })
  expect((await previewPdf(Buffer.from('%PDF-1.7'))).kind).toBe('unavailable')
  await expect(access(input)).rejects.toThrow()
})
