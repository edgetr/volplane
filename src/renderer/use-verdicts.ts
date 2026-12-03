import { useSyncExternalStore } from 'react'
import { subscribeVerdicts, verdictOf } from './verdicts'

// The verdicts of these bodies (verdicts.ts), as one string ("ok pending"), asking main for any not
// known yet; the component renders again when one arrives. An empty body is `ok`.
export function useVerdicts(...bodies: string[]) {
  return useSyncExternalStore(subscribeVerdicts, () => bodies.map(verdictOf).join(' '))
}
