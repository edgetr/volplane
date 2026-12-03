// Supplemental: synthetic colours and style text for the dark reader's colour adaptation. No mail.
import { describe, expect, it } from 'vitest'
import {
  adapt,
  adaptValue,
  brightness,
  colorTokens,
  contrast,
  ensureContrast,
  formatColor,
  fromLab,
  lift,
  palette,
  parseColor,
  toLab,
  type Rgba
} from '../src/shared/mail-colors'

const colors = palette({
  surface: '#20242b',
  ink: '#eceef4',
  accent: '#a39bff',
  muted: '#9aa1b2',
  line: '#3a404c'
})
const c = (value: string) => parseColor(value)!
const hue = (value: Rgba) => {
  const lab = toLab(value)
  return (Math.atan2(lab.b, lab.a) * 180) / Math.PI
}
const timed = <T>(task: () => T, bound = 400) => {
  const started = performance.now()
  const value = task()
  expect(performance.now() - started).toBeLessThan(bound)
  return value
}

describe('colours', () => {
  it('reads colours as mail writes them', () => {
    expect(c('#fff')).toEqual({ r: 255, g: 255, b: 255, a: 1 })
    expect(c('FFFFFF')).toEqual({ r: 255, g: 255, b: 255, a: 1 })
    expect(c('#11223380')).toMatchObject({ r: 17, g: 34, b: 51 })
    expect(c('#11223380').a).toBeCloseTo(0.5, 2)
    expect(c('rgb(10, 20, 30)')).toEqual({ r: 10, g: 20, b: 30, a: 1 })
    expect(c('rgba(10 20 30 / 50%)')).toEqual({ r: 10, g: 20, b: 30, a: 0.5 })
    expect(c('rgb(100%, 0%, 0%)')).toEqual({ r: 255, g: 0, b: 0, a: 1 })
    expect(c('hsl(120, 100%, 25%)')).toEqual({ r: 0, g: 128, b: 0, a: 1 })
    expect(c('Navy')).toEqual({ r: 0, g: 0, b: 128, a: 1 })
    expect(c('windowtext')).toEqual({ r: 0, g: 0, b: 0, a: 1 })
    expect(c('window')).toEqual({ r: 255, g: 255, b: 255, a: 1 })
    for (const value of [
      'transparent',
      'currentcolor',
      'var(--x)',
      'inherit',
      '#ggg',
      'rgb(1,2)',
      'lab(50 0 0)',
      'color-mix(in srgb, red, blue)'
    ])
      expect(parseColor(value), value).toBeNull()
    expect(formatColor({ r: 1, g: 2, b: 3, a: 1 })).toBe('#010203')
    expect(formatColor({ r: 1, g: 2, b: 3, a: 0.25 })).toBe('rgba(1,2,3,0.25)')
  })

  it('round-trips CIELAB and measures brightness and contrast as Chromium and WCAG do', () => {
    for (const value of [
      '#000000',
      '#ffffff',
      '#1a73e8',
      '#ff9900',
      '#20242b',
      '#7f7f7f',
      '#663300'
    ])
      expect(formatColor(fromLab(toLab(c(value))))).toBe(value)
    expect(toLab(c('#ffffff')).L).toBeCloseTo(100, 1)
    expect(brightness(c('#ffffff'))).toBe(255)
    expect(brightness(c('#ff0000'))).toBeCloseTo(76.245, 3)
    expect(contrast(c('#000000'), c('#ffffff'))).toBeCloseTo(21, 5)
    expect(contrast(c('#767676'), c('#ffffff'))).toBeCloseTo(4.54, 2)
  })
})

describe('designed mail', () => {
  it('turns a white background into the message card’s surface and black text into its ink', () => {
    expect(formatColor(adapt(c('#ffffff'), 'background', 'designed', colors)!)).toBe('#20242b')
    expect(formatColor(adapt(c('#000000'), 'text', 'designed', colors)!)).toBe('#eceef4')
    // A light grey panel lands just above the surface, still a panel.
    const panel = adapt(c('#f4f4f4'), 'background', 'designed', colors)!
    expect(toLab(panel).L).toBeGreaterThan(toLab(colors.surface).L)
    expect(toLab(panel).L).toBeLessThan(toLab(colors.surface).L + 6)
  })

  it('leaves mid-tone brand colours alone: backgrounds up to brightness 205, text from 150', () => {
    for (const value of ['#ff9900', '#1a73e8', '#003366', '#cccccc', '#e91e63'])
      expect(adapt(c(value), 'background', 'designed', colors), value).toEqual(c(value))
    for (const value of ['#ffffff', '#cccccc', '#ffd700', '#99ccff'])
      expect(adapt(c(value), 'text', 'designed', colors), value).toEqual(c(value))
  })

  it('inverts lightness only, so hue survives', () => {
    for (const [value, role] of [
      ['#ffeecc', 'background'],
      ['#e8f0fe', 'background'],
      ['#663300', 'text'],
      ['#1a237e', 'text'],
      ['#b71c1c', 'text']
    ] as const) {
      const before = c(value),
        after = adapt(before, role, 'designed', colors)!
      expect(Math.abs(hue(after) - hue(before)), value).toBeLessThan(12)
      if (role === 'background') expect(toLab(after).L).toBeLessThan(35)
      else expect(toLab(after).L).toBeGreaterThan(55)
    }
    // Chromium's L' = 110 − L for coloured text (less what falls outside sRGB at that lightness).
    const red = c('#b71c1c')
    expect(toLab(adapt(red, 'text', 'designed', colors)!).L).toBeCloseTo(
      Math.min(110 - toLab(red).L, 100),
      0
    )
    // Alpha stays.
    expect(adapt(c('rgba(255,255,255,0.5)'), 'background', 'designed', colors)!.a).toBe(0.5)
  })

  it('keeps a border’s contrast with what it was drawn on', () => {
    expect(toLab(adapt(c('#e5e5e5'), 'border', 'designed', colors)!).L).toBeLessThan(30)
    // A dark rule turns into a calm line between the app's strong line and its muted text, never a
    // bright frame; a coloured one keeps its hue.
    for (const value of ['#000000', '#333333', '#555555']) {
      const L = toLab(adapt(c(value), 'border', 'designed', colors)!).L
      expect(L, value).toBeGreaterThanOrEqual(toLab(colors.line).L - 0.5)
      expect(L, value).toBeLessThanOrEqual(toLab(colors.muted).L + 0.5)
    }
    expect(toLab(adapt(c('#000000'), 'border', 'designed', colors)!).L).toBeCloseTo((toLab(colors.line).L + toLab(colors.muted).L) / 2, 0)
    expect(Math.abs(hue(adapt(c('#1a237e'), 'border', 'designed', colors)!) - hue(c('#1a237e')))).toBeLessThan(12)
    expect(adapt(c('#999999'), 'border', 'designed', colors)).toEqual(c('#999999'))
  })
})

describe('plain mail', () => {
  it('drops white backgrounds and near-black text, so the app’s surface and ink show', () => {
    for (const value of ['#ffffff', 'white', '#fefefe', 'window', '#f8f8f8'])
      expect(adapt(c(value), 'background', 'plain', colors), value).toBeNull()
    for (const value of ['#000000', '#222222', 'windowtext', 'rgb(34,34,34)', '#444444'])
      expect(adapt(c(value), 'text', 'plain', colors), value).toBeNull()
    // A tinted background is no "no colour": it is adapted like a designed one.
    expect(adapt(c('#fff8e1'), 'background', 'plain', colors)).not.toBeNull()
  })

  it('keeps deliberate text colours, lightened to 4.5:1 on the surface with their hue', () => {
    for (const value of ['#1f497d', '#c00000', '#0563c1', '#38761d', '#888888']) {
      const after = adapt(c(value), 'text', 'plain', colors)!
      expect(contrast(after, colors.surface), value).toBeGreaterThanOrEqual(4.5)
      expect(contrast(after, colors.surface), value).toBeLessThan(6)
      if (Math.hypot(toLab(c(value)).a, toLab(c(value)).b) > 10)
        expect(Math.abs(hue(after) - hue(c(value))), value).toBeLessThan(15)
    }
    // Already readable: unchanged.
    expect(adapt(c('#ffcc00'), 'text', 'plain', colors)).toEqual(c('#ffcc00'))
  })

  it('draws grey rules in the app’s line colour', () => {
    expect(adapt(c('#cccccc'), 'border', 'plain', colors)).toEqual(colors.line)
    expect(adapt(c('rgb(204,204,204)'), 'border', 'plain', colors)).toEqual(colors.line)
  })
})

describe('buttons', () => {
  it('lifts a dark button just off the surface, keeping its hue', () => {
    const lifted = lift(c('#262626'), colors)
    expect(toLab(lifted).L).toBeCloseTo(toLab(colors.surface).L + 22, 0)
    const navy = lift(c('#0b1f44'), colors)
    expect(Math.abs(hue(navy) - hue(c('#0b1f44')))).toBeLessThan(12)
    expect(lift(c('#777777'), colors)).toEqual(c('#777777'))
  })
})

describe('native mail', () => {
  it('keeps its colours but for white backgrounds; its text stays as written', () => {
    expect(adapt(c('#ffffff'), 'background', 'native', colors)).toBeNull()
    expect(adapt(c('#333333'), 'text', 'native', colors)).toEqual(c('#333333'))
    expect(adapt(c('#111111'), 'background', 'native', colors)).toEqual(c('#111111'))
    expect(adapt(c('#1a73e8'), 'text', 'native', colors)).toEqual(c('#1a73e8'))
  })
})

describe('contrast floor', () => {
  it('reaches 4.5:1 by lightness alone, lighter on dark and well darker on light', () => {
    const cases: [string, string][] = [
      ['#555555', '#20242b'],
      ['#1a73e8', '#20242b'],
      ['#eceef4', '#ffd700'],
      ['#ffffff', '#ff9900'],
      ['#a39bff', '#3a3a3a'],
      ['#7f7f7f', '#808080']
    ]
    for (const [text, background] of cases) {
      const fixed = ensureContrast(c(text), c(background))
      expect(contrast(fixed, c(background)), `${text} on ${background}`).toBeGreaterThanOrEqual(4.5)
    }
    // Hue kept for a coloured text.
    const blue = ensureContrast(c('#1a73e8'), c('#20242b'))
    expect(Math.abs(hue(blue) - hue(c('#1a73e8')))).toBeLessThan(12)
    // On a light background the text goes dark enough for 7:1.
    expect(
      contrast(ensureContrast(c('#eceef4'), c('#ffd700')), c('#ffd700'))
    ).toBeGreaterThanOrEqual(7)
    // Enough already: unchanged.
    expect(ensureContrast(c('#eceef4'), c('#20242b'))).toEqual(c('#eceef4'))
  })
})

describe('style text', () => {
  it('finds colour tokens outside urls, strings and functions it can’t read', () => {
    const value = `#fff url("a#123456.png") linear-gradient(to right, rgba(0,0,0,.5), red) var(--x, #000) 'navy' solid 1px #abc`
    const tokens = colorTokens(value).map((token) => value.slice(token.start, token.end))
    expect(tokens).toEqual(['#fff', 'rgba(0,0,0,.5)', 'red', '#abc'])
    expect(colorTokens('border:1px solid')).toEqual([])
  })

  it('adapts a value’s colours, keeping everything else as written', () => {
    expect(adaptValue('#fff url(x.png) no-repeat', 'background', 'designed', colors)).toBe('#20242b url(x.png) no-repeat')
    expect(adaptValue('#000', 'text', 'designed', colors)).toBe('#eceef4')
    // Plain mail: a colour that is all of a value goes; in a shorthand it turns transparent.
    expect(adaptValue('#222', 'text', 'plain', colors)).toBeNull()
    expect(adaptValue('#ffffff url(x.png)', 'background', 'plain', colors)).toBe('transparent url(x.png)')
    expect(adaptValue('none', 'background', 'designed', colors)).toBe('none')
  })

  it('reads hostile values in time linear in their length', () => {
    for (const value of ['#fff '.repeat(50000), 'rgb('.repeat(50000), 'url('.repeat(50000), '"'.repeat(100001), '('.repeat(100000), '#f'.repeat(100000)])
      for (const mode of ['designed', 'plain'] as const) timed(() => adaptValue(value, 'background', mode, colors), 800)
    timed(() => colorTokens(`${'rgb(1,2,3) '.repeat(100000)}`), 800)
    timed(() => adaptValue('a'.repeat(200000), 'text', 'plain', colors), 800)
  })
})
