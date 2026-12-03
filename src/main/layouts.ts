import { createHash } from 'node:crypto'
import { results, type Request, type Result } from '../shared/contracts'

// Measured body layouts kept across restarts (the cache's `body_layouts`): what the measuring
// window found for a body (its height and fit, the images it paints, its dark-theme colours) is
// answered again for the same measurement without laying the body out. The key covers everything
// the measurement read: the document, the frame's width, the theme, the image sizes and refusals
// it was told, whether it scrolls, the pixel density of the screen it is laid out for, and
// Volplane's version (another Chromium may lay out differently). A pass cut short isn't kept.
export type LayoutStore = {
  bodyLayout: (accountId: string, messageId: string, key: string) => string | null
  saveBodyLayout: (accountId: string, messageId: string, key: string, value: string) => unknown
}
type Measure = Request<'measureMessage'>

// The reader names its own cascade layer anew each time it builds a body (a name the mail can't
// know), so the document is read with that one name, the exact one the request gives, as a fixed one.
const LAYER = 'vp0000000000000000'
export function layoutKey(request: Measure, density: number, version: string) {
  const { layout, ...measured } = request
  if (layout?.layer) measured.html = measured.html.split(layout.layer).join(LAYER)
  return createHash('sha256').update(JSON.stringify([version, density, measured])).digest('hex')
}

export async function measuredLayout(
  store: LayoutStore,
  request: Measure,
  density: number,
  version: string,
  measure: () => Promise<Result<'measureMessage'>>
): Promise<Result<'measureMessage'>> {
  const layout = request.layout
  if (!layout) return measure()
  const key = layoutKey(request, density, version)
  try {
    const stored = store.bodyLayout(layout.account, layout.message, key)
    if (stored) {
      const parsed = results.measureMessage.safeParse(JSON.parse(stored))
      if (parsed.success) return parsed.data
    }
  } catch {
    // An unreadable entry is measured again and replaced.
  }
  const value = await measure()
  if (!value.partial)
    try {
      store.saveBodyLayout(layout.account, layout.message, key, JSON.stringify(value))
    } catch {
      // The cache may be closing, or the message gone; the measurement still stands.
    }
  return value
}
