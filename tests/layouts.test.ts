import { expect, it, vi } from 'vitest'
import { layoutKey, measuredLayout, type LayoutStore } from '../src/main/layouts'

const result = (height: number, partial = false) => ({ height, fit: 1, wide: false, scroll: false, images: [], trackers: [], partial, paints: [], colors: null })
const store = () => {
  const values = new Map<string, string>()
  const value: LayoutStore & { values: typeof values } = {
    values,
    bodyLayout: vi.fn((account: string, message: string, key: string) => values.get(`${account}/${message}/${key}`) ?? null),
    saveBodyLayout: vi.fn((account: string, message: string, key: string, json: string) => values.set(`${account}/${message}/${key}`, json))
  }
  return value
}
const request = { html: '<p>Hi</p>', width: 552, dark: true, colors: true, layout: { account: 'a', message: 'm' } }

it('answers a body measured before from the stored layout, without measuring it again', async () => {
  const kept = store()
  const measure = vi.fn(async () => result(120))
  expect((await measuredLayout(kept, request, 2, '1.1.0', measure)).height).toBe(120)
  expect(await measuredLayout(kept, request, 2, '1.1.0', measure)).toEqual(result(120))
  expect(measure).toHaveBeenCalledTimes(1)
  // Another width, theme, document, density or Volplane version is measured.
  for (const [changed, density, version] of [
    [{ ...request, width: 553 }, 2, '1.1.0'],
    [{ ...request, dark: false }, 2, '1.1.0'],
    [{ ...request, html: '<p>Hi!</p>' }, 2, '1.1.0'],
    [{ ...request, sizes: [[0, 10, 10]] as [number, number, number][] }, 2, '1.1.0'],
    [request, 1, '1.1.0'],
    [request, 2, '1.1.1']
  ] as const)
    await measuredLayout(kept, changed, density, version, measure)
  expect(measure).toHaveBeenCalledTimes(7)
  // The message named is bookkeeping only: it isn't part of what was measured.
  expect(layoutKey({ ...request, layout: { account: 'a', message: 'other' } }, 2, '1.1.0')).toBe(layoutKey(request, 2, '1.1.0'))
})

it('keeps no pass cut short, measures again over an unreadable entry, and keeps nothing without a message', async () => {
  const kept = store()
  const partial = vi.fn(async () => result(80, true))
  await measuredLayout(kept, request, 1, 'v', partial)
  await measuredLayout(kept, request, 1, 'v', partial)
  expect(partial).toHaveBeenCalledTimes(2)
  expect(kept.values.size).toBe(0)
  kept.values.set(`a/m/${layoutKey(request, 1, 'v')}`, '{"height":"tall"}')
  const measure = vi.fn(async () => result(90))
  expect((await measuredLayout(kept, request, 1, 'v', measure)).height).toBe(90)
  expect(JSON.parse(kept.values.get(`a/m/${layoutKey(request, 1, 'v')}`)!).height).toBe(90)
  const { layout: _layout, ...anonymous } = request
  await measuredLayout(kept, anonymous, 1, 'v', measure)
  await measuredLayout(kept, anonymous, 1, 'v', measure)
  expect(measure).toHaveBeenCalledTimes(3)
  expect(kept.bodyLayout).toHaveBeenCalledTimes(3)
})

it('reads the reader’s own layer name as one fixed name, so a body built again matches after a restart', async () => {
  const body = (layer: string, text = 'Hi') => `<style>@layer ${layer}{html{zoom:1}}</style><p>${text}</p>`
  const first = { html: body('vp0123456789abcdef'), width: 552, layout: { account: 'a', message: 'm', layer: 'vp0123456789abcdef' } }
  const again = { html: body('vpfedcba9876543210'), width: 552, layout: { account: 'a', message: 'm', layer: 'vpfedcba9876543210' } }
  expect(layoutKey(again, 2, 'v')).toBe(layoutKey(first, 2, 'v'))
  const kept = store()
  const measure = vi.fn(async () => result(64))
  await measuredLayout(kept, first, 2, 'v', measure)
  expect((await measuredLayout(kept, again, 2, 'v', measure)).height).toBe(64)
  expect(measure).toHaveBeenCalledTimes(1)
  // Only the name the request gives: another such name the mail itself writes is part of the body.
  expect(layoutKey({ ...again, html: body('vpfedcba9876543210', 'vp0123456789abcdef') }, 2, 'v')).not.toBe(
    layoutKey({ ...first, html: body('vp0123456789abcdef', 'vpfedcba9876543210') }, 2, 'v')
  )
  // Without the name, the document is read as it is.
  const { layer: _layer, ...named } = again.layout
  expect(layoutKey({ ...again, layout: named }, 2, 'v')).not.toBe(layoutKey(first, 2, 'v'))
})
