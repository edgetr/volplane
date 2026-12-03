// Work that can wait until the window has shown the cached mail (AI model lists, the first sync,
// the update check). index.ts holds it from the start and lets it go STARTUP_DEFER after the
// window's first page; without a hold (tests, tools) it runs in the next turn as before.
let held: (() => void)[] | null = null

export function holdStartup() {
  held ??= []
}
export function releaseStartup() {
  const waiting = held ?? []
  held = null
  for (const run of waiting)
    try {
      run()
    } catch {
      /* One owner's failure never stops the others. */
    }
}
export function afterStartup(run: () => void) {
  if (held) held.push(run)
  else setImmediate(run)
}

// The deferred start itself (polling, update checks, held work): it runs once, when it is due and
// nothing holds it back. A Quit under way holds it back without ending it: a Quit cancelled (Keep
// Editing, a save that failed) tries again, so polling and update checks never stay off.
export function deferredStart(start: () => void, held: () => boolean) {
  let due = false,
    started = false
  const attempt = () => {
    if (!due || started || held()) return
    started = true
    start()
  }
  return {
    // The time has come (STARTUP_DEFER after the first page).
    due() {
      due = true
      attempt()
    },
    // Whatever held it back has ended.
    attempt
  }
}

// Switches that let another program on this computer run code in Volplane or drive its windows
// (Chromium's DevTools protocol, V8 flags, Node's inspector, an unpacked extension, a program
// named to start or wrap Volplane's own child processes, which would run as Volplane's child and
// be answered by the keychain helper), which no fuse turns off. A release refuses to start with
// any of them; development and package:mac builds keep them, since Playwright and perf drive
// those builds through the DevTools protocol.
export const DEBUG_SWITCHES = [
  'remote-debugging-port',
  'remote-debugging-pipe',
  'remote-debugging-address',
  'remote-allow-origins',
  'js-flags',
  'inspect',
  'inspect-brk',
  'inspect-port',
  'load-extension',
  'browser-subprocess-path',
  'renderer-cmd-prefix',
  'gpu-launcher',
  'utility-cmd-prefix',
  'ppapi-plugin-launcher'
] as const
export const refusedSwitch = (release: boolean, has: (name: string) => boolean) =>
  release ? (DEBUG_SWITCHES.find((name) => has(name)) ?? null) : null

// Variables that make main print what it does to standard error, where whoever started Volplane
// reads it: NODE_DEBUG every request's address (a Gmail search, an image's), NODE_DEBUG_NATIVE the
// TLS internals. Node reads them before any of Volplane's code runs, so removing them changes
// nothing, and a release refuses to start with them. The release fuses already turn off
// NODE_OPTIONS and NODE_EXTRA_CA_CERTS; NODE_TLS_REJECT_UNAUTHORIZED, read at each connection, is
// removed (index.ts). A proxy named by NODE_USE_ENV_PROXY and HTTPS_PROXY sees only host names, the
// certificate checks intact, and stays (a company's network may need one).
export const DEBUG_VARIABLES = ['NODE_DEBUG', 'NODE_DEBUG_NATIVE'] as const
export const refusedVariable = (release: boolean, env: NodeJS.ProcessEnv) =>
  release ? (DEBUG_VARIABLES.find((name) => env[name] !== undefined) ?? null) : null

// On macOS main finds programs by name only on launchd's own PATH, whatever it was started with. A
// library that runs one by name in Volplane's own session (electron-updater runs `sysctl` and
// `uname` when an update downloads) would otherwise run whatever another program put first on PATH
// (a launch environment, `launchctl setenv`), and that program could stand in for the keychain
// helper. Coding agents and `git init` get the user's PATH from the login shell (agents/detect.ts).
export const LAUNCHD_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
export function pinPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
  if (platform === 'darwin') env.PATH = LAUNCHD_PATH
}
