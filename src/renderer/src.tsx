import { createRoot } from 'react-dom/client'
import { App } from './App'
import { TooltipLayer } from './Tooltip'
import { startMotion } from './motion'
import { startDocking } from './docking'
import { preloadWhenIdle } from './lazy'
import './styles.css'
import { setWindows } from '../shared/platform'
// Windows gets its own keys and words (shared/platform.ts) and frame (styles.css, main's frame.ts).
const windows = /\bWindows\b/.test(navigator.userAgent)
setWindows(windows)
if (windows) document.documentElement.dataset.platform = 'windows'
startMotion()
startDocking()
// One root serves the main window and the composer popup, so one layer names icons in both.
createRoot(document.getElementById('root')!).render(
  <>
    <App />
    <TooltipLayer />
  </>
)
// The parts that load on their own (lazy.tsx) are asked for once the first paint is done.
preloadWhenIdle()
