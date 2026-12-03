import { app, Menu, nativeImage, Tray, type BrowserWindow } from 'electron'
import { join } from 'node:path'

// Windows has no Dock. Closing the last window leaves Volplane running there too (index.ts), and
// the notification area holds its icon: a click opens the window again, and its menu opens it or
// quits. The unread count, the Dock badge on macOS, is a dot on the taskbar button and the count
// in the icon's tooltip.
let tray: Tray | null = null
let shown = 0

const iconPath = () =>
  app.isPackaged ? join(process.resourcesPath, 'icon.ico') : join(app.getAppPath(), 'build', 'windows', 'icon.ico')

export function startTray(open: () => void) {
  if (process.platform !== 'win32' || tray) return
  tray = new Tray(nativeImage.createFromPath(iconPath()))
  tray.setToolTip(shown ? `Volplane: ${shown} unread` : 'Volplane')
  drawnTip = shown
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Volplane', click: open },
      { type: 'separator' },
      { label: 'Quit Volplane', click: () => app.quit() }
    ])
  )
  tray.on('click', open)
}
export function stopTray() {
  tray?.destroy()
  tray = null
  drawnTip = null
}

// A filled red dot for the taskbar button, drawn here so no image file is needed.
let dot: Electron.NativeImage | null = null
function badgeDot() {
  if (dot) return dot
  const size = 16
  const pixels = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const distance = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2)
      const alpha = Math.max(0, Math.min(1, size / 2 - 1 - distance + 0.5))
      // BGRA, premultiplied: #e5484d.
      pixels.set([0x4d * alpha, 0x48 * alpha, 0xe5 * alpha, 255 * alpha].map(Math.round), (y * size + x) * 4)
    }
  dot = nativeImage.createFromBitmap(pixels, { width: size, height: size })
  return dot
}
// Every sync step asks for the badge; the tooltip and the taskbar dot are redrawn only when the
// count, or the window showing it, changed.
let drawnTip: number | null = null
let drawn: { window: BrowserWindow; count: number } | null = null
export function windowsBadge(count: number, window: BrowserWindow | null, force = false) {
  if (process.platform !== 'win32') return
  shown = count
  if (tray && (force || drawnTip !== count)) {
    tray.setToolTip(count ? `Volplane: ${count} unread` : 'Volplane')
    drawnTip = count
  }
  if (!window || window.isDestroyed()) return
  // The dot only changes when the count goes from none to some or back; its text names the count.
  if (!force && drawn?.window === window && drawn.count === count) return
  window.setOverlayIcon(count ? badgeDot() : null, count ? `${count} unread` : '')
  drawn = { window, count }
}
// A window made after the count was set (opened again from the tray) shows it too.
export const restoreBadge = (window: BrowserWindow) => windowsBadge(shown, window, true)
