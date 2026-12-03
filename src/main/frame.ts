import { BrowserWindow, nativeTheme, type BrowserWindowConstructorOptions } from 'electron'
import type { Settings } from '../shared/settings'

// Each platform's own window frame. On macOS the traffic lights sit inset over Volplane's top bar.
// On Windows the top bar is the title bar, as in Windows' own apps: Windows draws minimize,
// maximize and close at the top right over a transparent overlay, in the app theme's ink, and the
// renderer keeps its controls clear of them (the titlebar-area CSS variables).
const windows = process.platform === 'win32'
const CAPTION_HEIGHT = 40
const ink = (dark: boolean) => (dark ? '#eceef4' : '#1b2030')
export const darkTheme = (theme: Settings['theme']) =>
  theme === 'dark' || (theme === 'system' && nativeTheme.shouldUseDarkColors)

export function windowFrame(theme: Settings['theme']): BrowserWindowConstructorOptions {
  if (!windows) return { titleBarStyle: 'hiddenInset' }
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: ink(darkTheme(theme)), height: CAPTION_HEIGHT }
  }
}
// The window that keeps Volplane running with its windows closed. macOS ends an app about two
// seconds after its last window goes, window-all-closed listener or not (macOS 27, Electron 44), and
// since macOS 27.2 a hidden window, or one at zero opacity, no longer counts. So on macOS this window
// is shown, but draws nothing (frameless, transparent, no page, no script, no bridge), sits off every
// screen, takes no clicks or focus, and stays out of Mission Control, the Dock and the Window menu.
// Windows has the notification-area icon for that (tray.ts), and there it stays hidden. Quit
// destroys it once everything is saved: a shown window with no page doesn't always answer a close.
// Restart to Update keeps it longer (releaseKeeper).
export function keepAliveWindow() {
  const keeper = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    // A window's usual size: macOS doesn't count a 1×1 window.
    width: 800,
    height: 600,
    ...(windows
      ? {}
      : { frame: false, transparent: true, hasShadow: false, focusable: false, hiddenInMissionControl: true, enableLargerThanScreen: true }),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false }
  })
  keeper.excludedFromShownWindowsMenu = true
  if (!windows) {
    keeper.setIgnoreMouseEvents(true)
    keeper.showInactive()
    keeper.setPosition(-20000, -20000)
  }
  return keeper
}
// What Quit does with the keeper once everything is saved. A plain Quit destroys it at once. A Quit
// for an update keeps it until the installer takes over: with autoInstallOnAppQuit off,
// Squirrel.Mac only fetches and checks the downloaded update after quitAndInstall, and macOS would
// end an app with no window shown before that finished. The installer announces itself with
// `before-quit-for-update` (Squirrel.Mac's, or electron-updater's on Windows), and the closing it
// starts needs the keeper gone; an install that never comes destroys it through the returned
// release before relaunching.
export function releaseKeeper(
  keeper: { isDestroyed(): boolean; destroy(): void } | null,
  installer: { once(event: 'before-quit-for-update', listener: () => void): unknown } | null
): () => void {
  const release = () => {
    if (keeper && !keeper.isDestroyed()) keeper.destroy()
  }
  if (installer) installer.once('before-quit-for-update', release)
  else release()
  return release
}
// The caption buttons follow the theme as the window does.
export function themeFrame(window: BrowserWindow, theme: Settings['theme']) {
  if (windows && !window.isDestroyed())
    window.setTitleBarOverlay({ color: '#00000000', symbolColor: ink(darkTheme(theme)), height: CAPTION_HEIGHT })
}
