import { expect, it } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import '../site/theme.js'

it('keeps the first search result in view and leaves IME confirmation to the input', () => {
  document.head.innerHTML = '<link href="/flight.css">'
  document.body.innerHTML = '<button id="cmd-trigger">Search</button><main id="top"></main>'
  document.dispatchEvent(new Event('DOMContentLoaded'))
  const skip = screen.getByRole('link', { name: 'Skip to content' })
  expect(document.body.firstElementChild).toBe(skip)
  expect(skip.getAttribute('href')).toBe('#top')
  expect(screen.getByRole('main').hasAttribute('tabindex')).toBe(true)
  const trigger = screen.getByRole('button', { name: /^Search the site/ })
  trigger.focus()
  trigger.click()
  const input = screen.getByRole('combobox')
  const list = screen.getByRole('listbox')
  fireEvent.input(input, { target: { value: 'unmatched query' } })
  const status = screen.getByRole('status')
  expect(status.textContent).toContain('No matches')
  expect(input.hasAttribute('aria-activedescendant')).toBe(false)
  fireEvent.input(input, { target: { value: 'inbox' } })
  expect(status.textContent).toBe('')
  expect(list.contains(document.getElementById(input.getAttribute('aria-activedescendant')!))).toBe(true)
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
