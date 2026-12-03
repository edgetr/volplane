// The app icon's paper envelope (build/Volplane.icon), drawn inline from the same shapes: a body,
// the flap with its engraved lines, and the violet unread bead.

// The engraved lines under the flap, from the icon's 02-flap layer.
const ENGRAVING: readonly (readonly [number, number, number])[] = [
  [320.5, 225.2, 0.33],
  [341.5, 252.7, 0.39],
  [362.5, 280.3, 0.46],
  [383.5, 307.8, 0.52],
  [404.5, 335.4, 0.58],
  [425.5, 363, 0.65],
  [446.5, 390.5, 0.71],
  [467.5, 418.1, 0.77],
  [488.5, 445.6, 0.84],
  [509.5, 473.2, 0.9],
  [530.5, 500.7, 0.96]
]

function Envelope({ stroke }: { stroke: number }) {
  return (
    <>
      <rect className="envelope-body" x="192" y="300" width="640" height="440" rx="34" strokeWidth={stroke} />
      <g className="envelope-ink" strokeLinecap="round">
        {ENGRAVING.map(([y, x, opacity]) => (
          <path key={y} d={`M${x} ${y}H${1024 - x}`} strokeWidth="9" opacity={opacity} />
        ))}
        <path d="M198 306L512 555.2L826 306" fill="none" strokeWidth={stroke} strokeLinejoin="round" />
      </g>
    </>
  )
}

// The app icon: the envelope on its tile, with the unread bead. Colours follow the icon's own light
// and dark appearances (styles.css, .app-icon).
export function AppIcon({ size = 80 }: { size?: number }) {
  return (
    <svg className="app-icon" viewBox="0 0 1024 1024" width={size} height={size} aria-hidden="true">
      <rect className="app-icon-tile" width="1024" height="1024" rx="228" />
      <Envelope stroke={28} />
      <circle className="app-icon-tile" cx="826" cy="306" r="112" />
      <circle className="app-icon-bead" cx="826" cy="306" r="80" />
    </svg>
  )
}

// Inbox zero: the same envelope without its bead, nothing unread, resting on the page in the
// theme's own colours (styles.css, .inbox-zero-art).
export function InboxZeroArt() {
  return (
    <svg className="inbox-zero-art" viewBox="160 260 704 560" width="112" height="89" aria-hidden="true">
      <ellipse className="inbox-zero-shadow" cx="512" cy="796" rx="260" ry="11" />
      <g className="inbox-zero-envelope">
        <Envelope stroke={18} />
      </g>
    </svg>
  )
}
