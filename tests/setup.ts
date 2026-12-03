// jsdom does no layout and has no Range geometry. The editor (ProseMirror) measures the selection
// when it scrolls it into view, from a timer that can fire after a test's own assertions.
if (typeof Range !== 'undefined') {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList
  Range.prototype.getBoundingClientRect ??= () => new DOMRect()
}
// jsdom loads no images, so every image decodes unless a test says otherwise.
if (typeof HTMLImageElement !== 'undefined') HTMLImageElement.prototype.decode ??= () => Promise.resolve()
// The window's lazily loaded parts (src/renderer/lazy.tsx) are loaded before each file's tests,
// after its mocks are registered, so they render at once as they do in the app after idle.
if (typeof window !== 'undefined') {
  const { beforeAll } = await import('vitest')
  beforeAll(async () => {
    // A file that checks what happens before a part has loaded sets this (tests/lazy-dialogs.test.tsx).
    if ((globalThis as { coldParts?: boolean }).coldParts) return
    const { preloadAll } = await import('../src/renderer/lazy')
    await preloadAll()
  })
}

export {}
