import type { Client } from './credential-store'

// Set at build time by electron.vite.config.ts from VOLPLANE_GOOGLE_CLIENT, a Google Desktop client
// JSON kept outside Git; Google treats an installed app's client secret as non-confidential. A
// release build (VOLPLANE_RELEASE=1) must embed one; a build without one can still import a personal client.
declare const __VOLPLANE_RELEASE__: boolean
declare const __VOLPLANE_GOOGLE_CLIENT__: Client | null

export const RELEASE = typeof __VOLPLANE_RELEASE__ !== 'undefined' && __VOLPLANE_RELEASE__
export const BUILT_IN_CLIENT: Client | null =
  typeof __VOLPLANE_GOOGLE_CLIENT__ !== 'undefined' ? __VOLPLANE_GOOGLE_CLIENT__ : null
