// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'

// Process-list reads answer with `table` (ps's pid, pgid and lstart columns), or fail when it is
// null, as when ps or PowerShell can't run.
const ran = vi.hoisted(() => [] as string[])
const list = vi.hoisted(() => ({ table: null as string | null }))
const read = vi.hoisted(() => (file: string, _args: string[], _options: object, done: (error: Error | null, stdout: string) => void) => {
  ran.push(file)
  if (list.table === null) done(new Error('failed'), '')
  else done(null, list.table)
})
// ps through runFile (own-session.ts), PowerShell through execFile.
vi.mock('node:child_process', () => ({ execFile: read }))
vi.mock('../src/main/own-session', () => ({ runFile: read }))
const { endGroup, survivors } = await import('../src/main/agents/orphans')

afterEach(() => {
  vi.restoreAllMocks()
  list.table = null
})
const posix = process.platform !== 'win32'
// A time as ps's lstart column writes it, in local time ("Sat Oct 24 10:00:00 2026").
const lstart = (at: number) => {
  const date = new Date(at)
  return `${date.toDateString().slice(0, 10)} ${date.toTimeString().slice(0, 8)} ${date.getFullYear()}`
}
const row = (pid: number, pgid: number, at: number) => `${pid} ${pgid} ${lstart(at)}`
const STARTED = Date.UTC(2026, 9, 24, 8)
const MINUTE = 60_000

it.runIf(process.platform !== 'win32')('recovery signals nothing it could not first confirm is the recorded group', async () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
  const group = { pid: 4242, started: 'Sat Oct 24 10:00:00 2026' }
  expect(await survivors(group)).toBeNull()
  expect(await endGroup(group, 50)).toBe(false)
  expect(kill).not.toHaveBeenCalled()
})

it.runIf(process.platform === 'win32')('Windows recovery never force-ends a host it could not first confirm', async () => {
  vi.useFakeTimers()
  try {
    const group = { pid: 4242, started: '2026-10-24T10:00:00.0000000Z' }
    const done = endGroup(group)
    await vi.advanceTimersByTimeAsync(45000)
    expect(await done).toBe(false)
    expect(ran.some((file) => /taskkill/i.test(file))).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

it.runIf(posix)('with its leader gone, a group is the recorded one only while a member predates when Volplane last saw it alive', async () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
  const group = { pid: 4242, started: lstart(STARTED), seen: STARTED + 30 * MINUTE }
  // The task's own child, started while the task ran, outlived Volplane: the group is ended.
  list.table = [row(4300, 4242, STARTED + 10 * MINUTE), row(4301, 4242, STARTED + 40 * MINUTE)].join('\n')
  expect(await survivors(group)).toEqual([4300, 4301])
  // The leader's ID went on to a new group whose leader has exited: every member is younger than
  // the last sign of the recorded group, so it is someone else's and nothing is signalled.
  list.table = [row(4400, 4242, STARTED + 2 * 60 * MINUTE), row(4401, 4242, STARTED + 3 * 60 * MINUTE)].join('\n')
  expect(await survivors(group)).toEqual([])
  expect(await endGroup(group, 50)).toBe(true)
  expect(kill).not.toHaveBeenCalled()
  // A record from before `seen` counts from the leader's start.
  const older = { pid: 4242, started: lstart(STARTED) }
  list.table = row(4300, 4242, STARTED + 10 * MINUTE)
  expect(await survivors(older)).toEqual([])
  list.table = row(4300, 4242, STARTED)
  expect(await survivors(older)).toEqual([4300])
})

it.runIf(posix)('recovery never reads or signals init, Volplane itself or its own group', async () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
  const at = lstart(STARTED)
  for (const pid of [0, 1, -1, process.pid]) {
    list.table = [row(pid, pid, STARTED), row(5000, pid, STARTED)].join('\n')
    expect(await survivors({ pid, started: at, seen: Date.now() })).toEqual([])
    expect(await endGroup({ pid, started: at, seen: Date.now() }, 50)).toBe(true)
  }
  // A recorded ID that is the process group Volplane runs in (an npm or shell leader).
  list.table = [row(7000, 7000, STARTED), row(process.pid, 7000, STARTED + MINUTE)].join('\n')
  expect(await survivors({ pid: 7000, started: at, seen: Date.now() })).toEqual([])
  expect(await endGroup({ pid: 7000, started: at, seen: Date.now() }, 50)).toBe(true)
  expect(kill).not.toHaveBeenCalled()
})
