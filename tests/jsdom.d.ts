// The part of jsdom the desktop checks use (it ships no types of its own).
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string)
    readonly window: Window & typeof globalThis
  }
}
