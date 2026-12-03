// Mail with fewer tags and characters than these can't reach a bound of the count in html-cost.ts
// however it is arranged (100 formatting elements opened again in 100 blocks is the most it can do),
// so no parse of it costs much: it is neither counted nor prepared first in the probe window
// (src/main/probe.ts). Apart from html-cost.ts so that main reads it without the parser.
const FEW_TAGS = 200
const SHORT = 64_000
export function fewTags(html: string) {
  let tags = html.length > SHORT ? FEW_TAGS : 0
  for (let at = html.indexOf('<'); at >= 0 && tags < FEW_TAGS; at = html.indexOf('<', at + 1)) tags++
  return tags < FEW_TAGS
}
// The longest mail HTML the window prepares: the largest body part main downloads (gmail.ts).
export const PROBE_LIMIT = 5_000_000
