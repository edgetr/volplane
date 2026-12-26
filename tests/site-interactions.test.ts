import { expect, it } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import '../site/theme.js'

it('keeps the first search result in view and leaves IME confirmation to the input', () => {
  document.head.innerHTML = '<link href="/flight.css">'
  document.body.innerHTML = '<button id="cmd-trigger">Search</button>'
  document.dispatchEvent(new Event('DOMContentLoaded'))
  const trigger = screen.getByRole('button', { name: /^Search the site/ })
  trigger.focus()
  trigger.click()
  const input = screen.getByRole('combobox')
  const list = screen.getByRole('listbox')
  list.scrollTop = 320
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(document.activeElement).toBe(trigger)
  trigger.click()
  expect(list.scrollTop).toBe(0)
  list.scrollTop = 120
  fireEvent.input(input, { target: { value: 'theme' } })
  expect(list.scrollTop).toBe(0)
  const theme = document.documentElement.dataset.theme
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  expect(document.activeElement).toBe(input)
  expect(document.documentElement.dataset.theme).toBe(theme)
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(document.documentElement.dataset.theme).not.toBe(theme)
  expect(document.activeElement).toBe(trigger)
})
