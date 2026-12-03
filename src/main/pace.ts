import { AppError } from './errors'
import { ticker } from './ticker'
import { runFile } from './own-session'

// How hard Volplane works in the background, from the power source and what the user is doing.
//
// Background work (the download of list details and prefetching bodies after a sync) runs freely
// on mains power with a window shown, slower while no window is shown (one step every SLOW_STEP),
// and waits while the computer runs on battery, in Low Power Mode or hot (a serious or critical
// thermal state), until that ends. Only work the user didn't ask for waits: scrolling past the
// downloaded Inbox and the conversations around the selected row still go at once, as do sync,
// opening, actions, sends and Clean start.
//
// Mail is polled every 30 seconds while a Volplane window has focus, every minute while the user
// is at the computer (a window shown or not, so notifications arrive with the windows closed),
// every three minutes after five idle minutes and every five while the screen is locked. Coming
// back (a window focused, input after an idle stretch, unlocking, waking) polls at once when the
// poll due by then is late.
export type Thermal = 'unknown' | 'nominal' | 'fair' | 'serious' | 'critical'
export type Power = { battery: boolean; lowPower: boolean; thermal: Thermal }
export type BackgroundMode = 'run' | 'slow' | 'pause'
export type Activity = { focused: boolean; shown: boolean; idle: 'active' | 'idle' | 'locked' | 'unknown' }

export const SLOW_STEP = 10_000
export const POLL = { focused: 30_000, active: 60_000, idle: 180_000, locked: 300_000 }
// Seconds without input after which the user counts as away.
export const IDLE_AFTER = 300
// A hidden or minimized window gives its caches back after this long.
export const TRIM_AFTER = 60_000
// How often the user's presence is looked at, to poll at once when input resumes after idling.
export const PRESENCE_EVERY = 5000
// How often Low Power Mode is read again on macOS (it has no event Electron reports).
export const LOW_POWER_EVERY = 10 * 60_000

export function backgroundMode(power: Power, shown: boolean): BackgroundMode {
  if (power.battery || power.lowPower || power.thermal === 'serious' || power.thermal === 'critical') return 'pause'
  return shown ? 'run' : 'slow'
}
export function pollEvery(activity: Activity) {
  if (activity.idle === 'locked') return POLL.locked
  if (activity.idle === 'idle') return POLL.idle
  return activity.focused ? POLL.focused : POLL.active
}

// Where background work waits between steps (a batch of list details, a whole conversation).
export class BackgroundGate {
  private mode: BackgroundMode = 'run'
  private waiters = new Set<() => void>()
  current() {
    return this.mode
  }
  set(mode: BackgroundMode) {
    if (mode === this.mode) return
    this.mode = mode
    this.nudge()
  }
  // Wakes every waiter to look again (the mode changed, or a step became urgent).
  nudge() {
    for (const waiter of [...this.waiters]) waiter()
  }
  // Resolves true at once while running, SLOW_STEP later while slowed and once resumed while
  // paused; false as soon as `urgent` holds (the caller's urgent work goes first, and the step it
  // waited for has not been let through). Cancellation rejects.
  async wait(signal: AbortSignal, urgent: () => boolean = () => false): Promise<boolean> {
    let slowSince: number | null = null
    for (;;) {
      if (signal.aborted) throw new AppError('cancelled', 'Operation cancelled.')
      if (this.mode === 'run') return true
      if (urgent()) return false
      if (this.mode === 'slow') {
        slowSince ??= performance.now()
        if (performance.now() - slowSince >= SLOW_STEP) return true
      } else slowSince = null
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const done = () => {
          clearTimeout(timer)
          this.waiters.delete(done)
          signal.removeEventListener('abort', abort)
          resolve()
        }
        const abort = () => {
          done()
          reject(new AppError('cancelled', 'Operation cancelled.'))
        }
        this.waiters.add(done)
        signal.addEventListener('abort', abort, { once: true })
        if (this.mode === 'slow') timer = setTimeout(done, Math.max(0, SLOW_STEP - (performance.now() - slowSince!)))
      })
    }
  }
}
export const backgroundGate = new BackgroundGate()

// Low Power Mode on macOS, as `pmset -g` reports it (no shell; false when it can't tell).
export function macLowPower(): Promise<boolean> {
  return new Promise((resolve) =>
    runFile('/usr/bin/pmset', ['-g'], { timeout: 3000 }, (error, stdout) =>
      resolve(!error && /^\s*lowpowermode\s+1\b/m.test(String(stdout)))
    )
  )
}

type Listener = (...args: never[]) => void
type Emitter = { on(event: string, listener: Listener): unknown; off(event: string, listener: Listener): unknown }
export type PaceHost = {
  power: Emitter & {
    isOnBatteryPower(): boolean
    getSystemIdleState(idleThreshold: number): Activity['idle']
    getCurrentThermalState?(): Thermal
  }
  app: Emitter
  // The trusted windows (the main window and composers).
  windows: () => { isVisible(): boolean; isMinimized(): boolean; isFocused(): boolean }[]
  poll: () => void
  // Every window is hidden or minimized, and has been for TRIM_AFTER.
  trim: () => void
  lowPower?: () => Promise<boolean>
  gate?: BackgroundGate
}

// Applies the pace above: the background gate, the poll's period and trimming hidden windows.
export class Pacer {
  private power: Power = { battery: false, lowPower: false, thermal: 'unknown' }
  private lastPoll = 0
  private stops: (() => void)[] = []
  private trimTimer: ReturnType<typeof setTimeout> | null = null
  private gate: BackgroundGate
  // Whether the user was away (idle or locked) when presence was last looked at.
  private away = false
  constructor(private host: PaceHost) {
    this.gate = host.gate ?? backgroundGate
  }
  // The shared clock's time (monotonic), which the poll's last run is kept on.
  private now() {
    return ticker.time()
  }
  activity(): Activity {
    const windows = this.host.windows()
    let idle: Activity['idle'] = 'unknown'
    try {
      idle = this.host.power.getSystemIdleState(IDLE_AFTER)
    } catch {
      /* Not every system reports it; the user counts as present. */
    }
    return {
      focused: windows.some((window) => window.isFocused()),
      shown: windows.some((window) => window.isVisible() && !window.isMinimized()),
      idle
    }
  }
  mode() {
    return backgroundMode(this.power, this.activity().shown)
  }
  // Starts polling (the first poll at once) and following power and windows.
  start() {
    this.power.battery = this.host.power.isOnBatteryPower()
    this.power.thermal = this.host.power.getCurrentThermalState?.() ?? 'unknown'
    const listen = (emitter: Emitter, event: string, listener: Listener) => {
      emitter.on(event, listener)
      this.stops.push(() => emitter.off(event, listener))
    }
    const powerChanged = () => {
      this.power.battery = this.host.power.isOnBatteryPower()
      this.update()
      void this.readLowPower()
    }
    listen(this.host.power, 'on-battery', powerChanged)
    listen(this.host.power, 'on-ac', powerChanged)
    listen(this.host.power, 'thermal-state-change', ((details: { state: Thermal }) => {
      this.power.thermal = details?.state ?? 'unknown'
      this.update()
    }) as Listener)
    for (const event of ['resume', 'unlock-screen', 'user-did-become-active']) listen(this.host.power, event, () => this.back())
    listen(this.host.app, 'browser-window-focus', () => this.back())
    this.stops.push(ticker.every(() => pollEvery(this.activity()), this.pollNow))
    // Input resuming after an idle stretch sends no event (a window that kept focus, no lock or
    // sleep), so presence is looked at on the shared clock too.
    this.away = this.isAway()
    this.stops.push(ticker.every(PRESENCE_EVERY, () => this.presence()))
    if (this.host.lowPower) this.stops.push(ticker.every(LOW_POWER_EVERY, () => void this.readLowPower()))
    void this.readLowPower()
    this.pollNow()
    this.update()
  }
  stop() {
    for (const stop of this.stops.splice(0)) stop()
    if (this.trimTimer) clearTimeout(this.trimTimer)
    this.trimTimer = null
  }
  // A window was shown, hidden, minimized, restored, focused or closed.
  windowsChanged() {
    this.update()
  }
  private pollNow = () => {
    this.lastPoll = this.now()
    this.host.poll()
  }
  // The user came back: a poll due by the new, shorter period runs now.
  private back() {
    this.update()
    if (this.now() - this.lastPoll >= pollEvery(this.activity())) this.pollNow()
    ticker.reschedule(this.pollNow, this.lastPoll)
  }
  private isAway() {
    const idle = this.activity().idle
    return idle === 'idle' || idle === 'locked'
  }
  private presence() {
    const away = this.isAway()
    if (this.away && !away) this.back()
    this.away = away
  }
  private async readLowPower() {
    if (!this.host.lowPower) return
    const value = await this.host.lowPower().catch(() => false)
    if (value === this.power.lowPower) return
    this.power.lowPower = value
    this.update()
  }
  private update() {
    const shown = this.activity().shown
    this.gate.set(backgroundMode(this.power, shown))
    if (shown) {
      if (this.trimTimer) clearTimeout(this.trimTimer)
      this.trimTimer = null
    } else if (!this.trimTimer && this.host.windows().length) {
      this.trimTimer = setTimeout(() => {
        this.trimTimer = null
        if (!this.activity().shown) this.host.trim()
      }, TRIM_AFTER)
      this.trimTimer.unref?.()
    }
  }
}
