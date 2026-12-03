import type { Bridge } from '../shared/contracts'
declare global {
  interface Window {
    volplane: Bridge
  }
}
