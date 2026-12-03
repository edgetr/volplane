import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { runFile } from '../own-session'

// A task's process group as recorded when it started: its leader's process ID and start time, and
// when Volplane last knew it alive (`seen`, epoch ms, kept up while the task runs). After a crash
// the group may outlive Volplane; on the next start it is found by these, so a process ID reused
// since by something else is never signalled.
//
// Windows has no process groups. There the leader is a small PowerShell host (`contained`) that
// starts the agent inside a job object no process can leave and that Windows ends whole once the
// host exits. The host waits for the agent to exit, for Volplane to ask it to stop (`stopJob`), or
// for Volplane itself to end (a crash too); then it ends the job, waits for as long as it takes
// until Windows reports no process left in it, and only then exits with the agent's code. So a
// host still running is a task whose processes may not all have ended, and a host gone is one
// whose processes all have, whatever they did (a shell that starts a server and exits at once).
// Nothing ends a host by force, which would lose that.
export type ProcessIdentity = { pid: number; started: string; seen?: number }
const windows = process.platform === 'win32'
// Never init, Volplane itself, or what kill(-1) would reach (every process the user has).
const foreign = (pid: number) => Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid

// ps's output, or null when it failed (on macOS also when -p names no process).
function ps(args: string[]): Promise<string | null> {
  return new Promise((resolve) =>
    runFile('/bin/ps', args, { timeout: 5000, maxBuffer: 1 << 20 }, (error, stdout) => resolve(error ? null : stdout))
  )
}
const powershell = () => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
// Windows: a process's creation time (UTC, ISO 8601), '' when it isn't running, or null when the
// process list can't be read.
function created(pid: number): Promise<string | null> {
  const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o') } else { '-' }`
  return new Promise((resolve) =>
    execFile(powershell(), ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15000, windowsHide: true }, (error, stdout) => {
      const value = stdout.trim()
      resolve(error || !value ? null : value === '-' ? '' : value)
    })
  )
}

// One argument as Windows programs read their command line (the C runtime's rules).
export function quoteArg(arg: string) {
  if (arg && !/[\s"]/.test(arg)) return arg
  let quoted = '"'
  let slashes = 0
  for (const char of arg) {
    if (char === '\\') {
      slashes++
      continue
    }
    quoted += '\\'.repeat(char === '"' ? slashes * 2 + 1 : slashes) + char
    slashes = 0
  }
  return quoted + '\\'.repeat(slashes * 2) + '"'
}
// The job host: compiles a few Win32 calls, starts the command suspended with this process's
// standard handles, puts it in a job that kills every member when its last handle closes, lets it
// run until it exits, the stop event is set or Volplane's process ends, then ends the job, waits
// for it to empty and exits with the command's code (1 when it was stopped).
const HOST = `
$source = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class VolplaneJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long a; public long b; public uint Flags; public UIntPtr c; public UIntPtr d; public uint e; public UIntPtr f; public uint g; public uint h; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic Basic; public ulong i1, i2, i3, i4, i5, i6; public UIntPtr m1, m2, m3, m4; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Startup { public int cb; public string r, d, t; public int x, y, w, h, cx, cy, fill, Flags; public short show, r2; public IntPtr r3, Input, Output, Error; }
  [StructLayout(LayoutKind.Sequential)] struct Info { public IntPtr Process, Thread; public int Pid, Tid; }
  [StructLayout(LayoutKind.Sequential)] struct Accounting { public long a, b, c, d; public uint Faults, Total, Active, Terminated; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr a, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Extended info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, ref Accounting info, int size, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint ms);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcess(string app, StringBuilder line, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref Startup si, out Info pi);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  public static int Run(string line, int owner, string stopName) {
    // SYNCHRONIZE on Volplane's process: its end, a crash too, ends the task.
    IntPtr volplane = OpenProcess(0x00100000, false, owner);
    if (volplane == IntPtr.Zero) return 124;
    EventWaitHandle stop = new EventWaitHandle(false, EventResetMode.ManualReset, stopName);
    if (stop.WaitOne(0)) return 1;
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    Extended limits = new Extended();
    limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Extended)))) return 121;
    Startup si = new Startup();
    si.cb = Marshal.SizeOf(typeof(Startup));
    si.Flags = 0x100; // STARTF_USESTDHANDLES
    si.Input = GetStdHandle(-10); si.Output = GetStdHandle(-11); si.Error = GetStdHandle(-12);
    foreach (IntPtr h in new IntPtr[] { si.Input, si.Output, si.Error }) SetHandleInformation(h, 1, 1);
    Info pi;
    // CREATE_SUSPENDED | CREATE_NO_WINDOW: nothing runs before it is in the job.
    if (!CreateProcess(null, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true, 0x08000004, IntPtr.Zero, null, ref si, out pi)) return 122;
    if (!AssignProcessToJobObject(job, pi.Process)) { TerminateProcess(pi.Process, 1); return 123; }
    ResumeThread(pi.Thread);
    uint which = WaitForMultipleObjects(3, new IntPtr[] { pi.Process, stop.SafeWaitHandle.DangerousGetHandle(), volplane }, false, 0xFFFFFFFF);
    uint code = 1;
    if (which == 0) GetExitCodeProcess(pi.Process, out code);
    TerminateJobObject(job, 1);
    // Ending a process finishes asynchronously (pending I/O first): the job is empty only once
    // Windows says so.
    Accounting count = new Accounting();
    while (!QueryInformationJobObject(job, 1, ref count, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero) || count.Active != 0) Thread.Sleep(100);
    return (int)code;
  }
}
'@
# The stop event exists before anything slow, so Volplane can ask at once.
$stopEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::ManualReset, $env:VOLPLANE_JOB_STOP)
try { Add-Type -TypeDefinition $source } catch { [Console]::Error.WriteLine('Windows could not start the task in a job.'); exit 120 }
$line = $env:VOLPLANE_JOB_COMMAND
$owner = [int]$env:VOLPLANE_JOB_OWNER
$stop = $env:VOLPLANE_JOB_STOP
Remove-Item Env:VOLPLANE_JOB_COMMAND, Env:VOLPLANE_JOB_OWNER, Env:VOLPLANE_JOB_STOP
exit [VolplaneJob]::Run($line, $owner, $stop)
`
const HOST_ARGS = ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(HOST, 'utf16le').toString('base64')]
// Windows: how to start a command inside its job host, and the name of the event that stops it.
// Its standard streams are the command's.
export function contained(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const stop = `Local\\Volplane-${randomUUID()}`
  return {
    command: powershell(),
    args: HOST_ARGS,
    stop,
    env: {
      ...env,
      VOLPLANE_JOB_COMMAND: [command, ...args].map(quoteArg).join(' '),
      VOLPLANE_JOB_OWNER: String(process.pid),
      VOLPLANE_JOB_STOP: stop
    }
  }
}
// Windows: asks a job host to end its job (it then exits once the job is empty). False when the
// event couldn't be set, the host having gone or never made it.
export function stopJob(stop: string): Promise<boolean> {
  if (!/^Local\\Volplane-[0-9a-f-]{36}$/.test(stop)) return Promise.resolve(false)
  const script = `[System.Threading.EventWaitHandle]::OpenExisting('${stop}').Set() | Out-Null`
  return new Promise((resolve) =>
    execFile(powershell(), ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15000, windowsHide: true }, (error) => resolve(!error))
  )
}
// When a process started, as ps reports it ("Thu Oct 23 17:08:44 2026"; on Windows its creation
// time in ISO 8601), or null when it is gone.
export async function processStart(pid: number): Promise<string | null> {
  if (windows) return (await created(pid)) || null
  return (await ps(['-o', 'lstart=', '-p', String(pid)]))?.trim() || null
}
// The members of a process group still running that belong to the recorded group: the leader with
// its recorded start time, or (the leader gone) members that started no earlier than it did, one
// of them no later than Volplane last saw the group alive; on Windows the job host while it runs,
// since its job ends with it. Null when the system's process list can't be read: then nothing is
// known to be gone.
export async function survivors(identity: ProcessIdentity): Promise<number[] | null> {
  if (!foreign(identity.pid)) return []
  if (windows) {
    const started = await created(identity.pid)
    return started === null ? null : started === identity.started ? [identity.pid] : []
  }
  const since = Date.parse(identity.started)
  if (Number.isNaN(since)) return []
  // A record from before Volplane kept `seen` counts from the leader's start.
  const seen = identity.seen ?? since
  const table = await ps(['-A', '-o', 'pid=,pgid=,lstart='])
  if (table === null) return null
  const rows = table.split('\n')
  const members: number[] = []
  let leader: string | null = null,
    earliest = Infinity
  for (const row of rows) {
    const match = row.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    if (!match) continue
    const pid = Number(match[1]),
      pgid = Number(match[2])
    // Volplane's own group is never a task's.
    if (pid === process.pid && pgid === identity.pid) return []
    if (pgid !== identity.pid) continue
    const start = Date.parse(match[3]!.trim())
    if (pid === identity.pid) leader = match[3]!.trim()
    if (start >= since) {
      members.push(pid)
      earliest = Math.min(earliest, start)
    }
  }
  // A different leader with this ID means the group is someone else's.
  if (leader !== null && leader !== identity.started) return []
  // With the leader gone, the ID can be a new group's once every member of the recorded one has
  // ended: such a group has only members started after Volplane last saw the recorded one alive.
  if (leader === null && !(earliest <= seen)) return []
  return members
}
// Ends what is left of a recorded group once it is shown to be that group: the whole group gets
// SIGTERM, then SIGKILL after the grace period, until no member remains (so a child started
// meanwhile goes too). True only once the group is seen gone.
// A process list that can't be read stops it there: nothing is signalled without a read showing
// the group is still the recorded one, and the group isn't confirmed gone.
export async function endGroup(identity: ProcessIdentity, graceMs = 5000): Promise<boolean> {
  if (windows) return endTree(identity)
  const left = async () => {
    const members = await survivors(identity)
    if (members === null) throw new Unknown()
    return members.length
  }
  try {
    return await signalGroup(identity, graceMs, left)
  } catch (error) {
    if (error instanceof Unknown) return false
    throw error
  }
}
class Unknown extends Error {}
async function signalGroup(identity: ProcessIdentity, graceMs: number, left: () => Promise<number>) {
  if (!(await left())) return true
  const signal = (value: NodeJS.Signals) => {
    if (!foreign(identity.pid)) return
    try {
      process.kill(-identity.pid, value)
    } catch {
      // gone
    }
  }
  signal('SIGTERM')
  const deadline = Date.now() + graceMs
  while ((await left()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200))
  for (let attempt = 0; attempt < 5 && (await left()); attempt++) {
    signal('SIGKILL')
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return !(await left())
}

// Windows: the job host is ended with its tree (/T /F), and its job with it, until it is seen gone.
// Windows, after a crash: a host still running ends its job by itself once it sees Volplane gone,
// and exits only once the job is empty, so it is waited for, never ended: gone is confirmed, still
// there after 40 seconds (or a process list that can't be read) is not, and is asked again at the
// next task's start.
async function endTree(identity: ProcessIdentity): Promise<boolean> {
  for (let second = 0; second < 40; second++) {
    if ((await survivors(identity))?.length === 0) return true
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  return (await survivors(identity))?.length === 0
}
