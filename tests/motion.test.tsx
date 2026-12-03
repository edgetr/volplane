import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'
import { startMotion } from '../src/renderer/motion'

afterEach(cleanup)

describe('exit copies', () => {
  beforeAll(() => {
    // jsdom has no Web Animations; a copy that never finishes stays in place to be inspected.
    Element.prototype.animate = function () {
      return { finished: new Promise(() => {}), cancel() {} } as unknown as Animation
    }
    startMotion()
  })

  it('never carry what was typed into a closing dialog', async () => {
    const dialog = document.createElement('div')
    dialog.className = 'dialog settings-dialog'
    dialog.innerHTML = `
      <form class="key-entry">
        <input type="password" class="key-field" placeholder="Paste an API key" value="sk-attribute-marker">
        <input type="text" class="filter" value="attribute-marker">
        <input type="hidden" value="hidden-marker">
        <textarea>default-marker</textarea>
        <select><option value="a">A</option><option value="b" selected>B</option></select>
        <div class="editor" contenteditable="true"><p>editable-marker</p></div>
        <p class="static">Theme</p>
      </form>`
    document.body.append(dialog)
    dialog.querySelector<HTMLInputElement>('.key-field')!.value = 'sk-typed-marker'
    dialog.querySelector<HTMLInputElement>('.filter')!.value = 'typed-marker'
    dialog.querySelector('textarea')!.value = 'typed-area-marker'
    dialog.remove()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const ghost = document.querySelector<HTMLElement>('.settings-dialog.exit-ghost')!
    expect(ghost).toBeTruthy()
    expect(ghost.inert).toBe(true)
    // The password field itself is gone; an empty box of the same class keeps the layout.
    expect(ghost.querySelector('input[type="password"]')).toBeNull()
    const stand = ghost.querySelector<HTMLInputElement>('input.key-field')!
    expect(stand.value).toBe('')
    expect(stand.hasAttribute('value')).toBe(false)
    for (const field of ghost.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      'input, textarea'
    ))
      expect(field.value).toBe('')
    expect(ghost.querySelector('select')!.selectedIndex).toBe(-1)
    expect(ghost.querySelector('.editor')!.textContent).toBe('')
    expect(ghost.querySelector('.static')!.textContent).toBe('Theme')
    expect(ghost.outerHTML).not.toMatch(/marker/)
    ghost.remove()
  })
})
