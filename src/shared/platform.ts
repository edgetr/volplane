// Which desktop platform Volplane runs on, for the words and keys that differ (keys.ts). Electron's
// main process knows from the start, so text built when a module loads reads right; the renderer
// is told once at startup from its user agent (src.tsx); tests and plain Node read as macOS.
let windows =
  typeof process !== 'undefined' &&
  (process as NodeJS.Process & { type?: string }).type === 'browser' &&
  process.platform === 'win32'
export function setWindows(value: boolean) {
  windows = value
}
export const onWindows = () => windows

// The words for the computer and its system: "this Mac" and macOS, or "this PC" and Windows.
export const deviceName = () => (windows ? 'PC' : 'Mac')
export const thisDevice = () => `this ${deviceName()}`
export const systemName = () => (windows ? 'Windows' : 'macOS')

// The system's text font for message bodies, as the app's own CSS names it (styles.css, --font):
// San Francisco on macOS, Windows 11's Segoe UI Variable (Segoe UI before it) on Windows.
export const readerFont = () =>
  windows
    ? "'Segoe UI Variable Text','Segoe UI',sans-serif"
    : "-apple-system,BlinkMacSystemFont,'SF Pro Text',sans-serif"
