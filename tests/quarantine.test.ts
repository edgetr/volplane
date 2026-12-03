import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openCalendarFile, quarantine, removeTemporary, saveMarked, sweepTemporary, sweepTemporaryAtStart, temporaryFolder } from '../src/main/mail/attachments'

const windows = process.platform === 'win32'
// The mark the platform checks before opening a file: macOS's quarantine flag, Windows' Mark of the Web.
const mark = (file: string) =>
  windows
    ? readFileSync(`${file}:Zone.Identifier`, 'utf8')
    : execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', file]).toString().trim()

let directory = ''
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'volplane-quarantine-'))
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

it('a file saved from mail carries the quarantine flag macOS checks before opening it', async () => {
  const file = join(directory, 'invoice.pdf')
  writeFileSync(file, 'bytes')
  await quarantine(file, Date.UTC(2026, 9, 19))
  expect(mark(file)).toBe(
    windows ? '[ZoneTransfer]\r\nZoneId=3\r\n' : `0081;${(Date.UTC(2026, 9, 19) / 1000).toString(16)};Volplane;`
  )
  expect(readFileSync(file, 'utf8')).toBe('bytes')
})

it('a file that cannot be marked is reported, not saved silently unmarked', async () => {
  await expect(quarantine(join(directory, 'missing.pdf'))).rejects.toThrow()
  expect(readdirSync(directory)).toEqual([])
})

it('a PDF or export saved from mail lands marked and owner-only, replacing the chosen file', async () => {
  const file = join(directory, 'Mail.pdf')
  writeFileSync(file, 'old')
  await saveMarked(file, Buffer.from('%PDF-1.7'))
  expect(readFileSync(file, 'utf8')).toBe('%PDF-1.7')
  if (!windows) expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(mark(file)).toMatch(windows ? /ZoneId=3/ : /^0081;/)
  expect(readdirSync(directory)).toEqual(['Mail.pdf'])
})

it('an invite opens from a private, owner-only, marked file, removed when it cannot be opened', async () => {
  const ics = 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'
  let opened = ''
  await openCalendarFile(ics, async (path) => {
    opened = path
    expect(readFileSync(path, 'utf8')).toBe(ics)
    expect(mark(path)).toMatch(windows ? /ZoneId=3/ : /^0081;/)
    if (!windows) {
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700)
    }
    return ''
  })
  expect(opened.endsWith('invite.ics')).toBe(true)
  rmSync(join(opened, '..'), { recursive: true, force: true })
  let failed = ''
  await expect(
    openCalendarFile(ics, async (path) => {
      failed = path
      return 'No application knows how to open it.'
    })
  ).rejects.toThrow('could not be opened')
  expect(() => statSync(failed)).toThrow()
})

it('mail a Quit or crash left in an invite, print or preview folder is removed at the next start, a fresh one and other folders are not', async () => {
  const left = ['volplane-invite-old', 'volplane-print-old', 'volplane-preview-old'].map((name) => join(directory, name)),
    fresh = join(directory, 'volplane-print-fresh'),
    other = join(directory, 'volplane-other-old'),
    file = join(directory, 'volplane-print-file')
  for (const folder of [...left, fresh, other]) {
    mkdirSync(folder)
    writeFileSync(join(folder, 'print.html'), '<p>mail</p>')
  }
  writeFileSync(file, 'not a folder')
  const hourAgo = new Date(Date.now() - 3600000)
  for (const path of [...left, other, file]) utimesSync(path, hourAgo, hourAgo)
  await sweepTemporary(Date.now(), directory)
  expect(left.map((path) => existsSync(path))).toEqual([false, false, false])
  expect([existsSync(fresh), existsSync(other), existsSync(file)]).toEqual([true, true, true])
})

it('the sweep never removes a folder this process still uses, however old', async () => {
  // The system's temporary folder is this test's own (TMPDIR on macOS, TEMP and TMP on Windows).
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP }
  Object.assign(process.env, { TMPDIR: directory, TEMP: directory, TMP: directory })
  try {
    expect(tmpdir()).toBe(directory)
    const printing = await temporaryFolder('print')
    writeFileSync(join(printing, 'print.html'), '<p>mail</p>')
    const hourAgo = new Date(Date.now() - 3600000)
    utimesSync(printing, hourAgo, hourAgo)
    await sweepTemporary()
    expect(existsSync(join(printing, 'print.html'))).toBe(true)
    await removeTemporary(printing)
    expect(existsSync(printing)).toBe(false)
  } finally {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
  }
})

it('a folder a crash left just before the start is removed by the later sweep once it is old enough', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
  try {
    const left = join(directory, 'volplane-print-crash')
    mkdirSync(left)
    writeFileSync(join(left, 'print.html'), '<p>mail</p>')
    await sweepTemporaryAtStart(directory)
    expect(existsSync(left)).toBe(true)
    await vi.advanceTimersByTimeAsync(11 * 60000)
    vi.useRealTimers()
    await vi.waitFor(() => expect(existsSync(left)).toBe(false))
  } finally {
    vi.useRealTimers()
  }
})
