import { afterEach, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { Kbd } from '../src/renderer/ui'
import { setWindows } from '../src/shared/platform'

afterEach(() => {
  cleanup()
  setWindows(false)
})

it('a keycap shows the binding as the platform writes it and keeps the chord for its motion', () => {
  const mac = render(<Kbd binding="⇧⌘M" />)
  expect(mac.container.querySelector('kbd')!.textContent).toBe('⇧⌘M')
  mac.unmount()
  setWindows(true)
  const windows = render(<Kbd binding="G I / ⇧⌘M" />)
  const caps = [...windows.container.querySelectorAll('kbd')]
  expect(caps.map((cap) => cap.textContent)).toEqual(['G', 'I', 'Ctrl+Shift+M'])
  expect(caps.map((cap) => cap.dataset.key)).toEqual(['G', 'I', '⇧⌘M'])
})
