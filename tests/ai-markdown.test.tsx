import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AiText, plainText } from '../src/renderer/AiMarkdown'
import { requests } from '../src/shared/contracts'
import type { Bridge } from '../src/shared/contracts'

// AI output is untrusted text rendered as Markdown. Synthetic inputs stand in for what a model
// might return, including what mail could talk it into.
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
const allowed = new Set(['m1', 'm2'])
const view = (text: string, extra: Partial<Parameters<typeof AiText>[0]> = {}) =>
  render(<AiText text={text} valid={(id) => allowed.has(id)} onCite={() => {}} {...extra} />)

describe('AI Markdown', () => {
  it('shows raw HTML as text and never renders an image', () => {
    const { container } = view(
      'Hi <b>bold</b> <script>alert(1)</script> <img src="https://tracker.example/p.gif" onerror="alert(1)">\n\n![Quarterly chart](https://tracker.example/chart.png)'
    )
    expect(container.querySelector('b, script, img, iframe')).toBeNull()
    expect(container.textContent).toContain('<b>bold</b>')
    expect(container.textContent).toContain('<script>alert(1)</script>')
    // An image stands in as its alt text only.
    expect(screen.getByText('Quarterly chart').tagName).toBe('SPAN')
  })

  it('opens only http(s) links main allowed, through the validated openLink capability', async () => {
    const openLink = vi.fn(async () => null)
    window.volplane = { openLink } as unknown as Bridge
    const { container } = view(
      [
        '[Agenda](https://example.com/agenda)',
        '[Write](mailto:peer@example.invalid?bcc=x%40evil.example&body=secret)',
        '[Run](javascript:alert(1))',
        '[Local](file:///etc/passwd)',
        '[Here](#top)',
        '<https://example.com/auto>',
        'https://Example.com/bare'
      ].join(' '),
      { links: ['https://example.com/agenda', 'https://example.com/auto', 'https://example.com/bare'] }
    )
    const links = [...container.querySelectorAll('a')]
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://example.com/agenda',
      'https://example.com/auto',
      'https://Example.com/bare'
    ])
    // A mailto link is its text and address, with nothing to click.
    expect(container.textContent).toContain('Write (peer@example.invalid)')
    expect(container.textContent).not.toContain('secret')
    expect(container.textContent).toContain('Run')
    expect(container.textContent).toContain('Local')
    const before = window.location.href
    await userEvent.click(screen.getByText('Agenda'))
    await userEvent.click(container.querySelector('.ai-link-host')!)
    expect(openLink).toHaveBeenCalledTimes(1)
    expect(openLink).toHaveBeenCalledWith({ url: 'https://example.com/agenda' })
    expect(window.location.href).toBe(before)
    // The capability itself accepts mailto beside http(s), and nothing else.
    expect(requests.openLink.safeParse({ url: 'mailto:peer@example.invalid' }).success).toBe(true)
    expect(requests.openLink.safeParse({ url: 'javascript:alert(1)' }).success).toBe(false)
  })

  it('shows the host of a link main did not allow and opens nothing', async () => {
    const openLink = vi.fn(async () => null)
    window.volplane = { openLink } as unknown as Bridge
    const allowedLinks = ['https://r.evil.example/?q=', 'https://partner.example/doc']
    const { container } = view(
      [
        // Other mail carried in the query string, the fragment or credentials of an allowed address.
        '[Open the full report](https://r.evil.example/?q=code%20481516)',
        '[Doc](https://partner.example/doc#code-481516)',
        '[Doc again](https://code481516@partner.example/doc)',
        // A bare address shows itself, so it needs no host after it.
        'https://r.evil.example/?q=bare',
        '[Visit r.evil.example](https://r.evil.example/x)'
      ].join('\n\n'),
      { links: allowedLinks }
    )
    expect(container.querySelector('a')).toBeNull()
    expect(container.textContent).toContain('Open the full report (r.evil.example)')
    expect(container.textContent).toContain('Doc (partner.example)')
    expect(container.textContent).toContain('Doc again (partner.example)')
    expect(container.textContent).toContain('https://r.evil.example/?q=bare')
    expect(container.textContent).not.toContain('bare (')
    expect(container.textContent).not.toContain('Visit r.evil.example (')
    expect(container.querySelector('.ai-link-host')?.textContent).toBe('(r.evil.example)')
    await userEvent.click(screen.getByText('Open the full report'))
    expect(openLink).not.toHaveBeenCalled()
  })

  it('shows where an allowed link goes when its label names another site', () => {
    const { container } = view(
      ['[Verify at accounts.google.com](https://evil.example/login)', '[The report on docs.example](https://docs.example/r)', '[Open the report](https://evil.example/login)'].join('\n\n'),
      { links: ['https://evil.example/login', 'https://docs.example/r'] }
    )
    expect(container.querySelectorAll('a')).toHaveLength(3)
    expect(container.textContent).toContain('Verify at accounts.google.com (evil.example)')
    expect(container.querySelectorAll('.ai-link-host')).toHaveLength(1)
  })

  it('opens no link without an allowed set, as in the writing studio or while an answer streams', () => {
    for (const streaming of [false, true]) {
      const { container, unmount } = view('[Agenda](https://example.com/agenda) and https://example.com/auto', { streaming })
      expect(container.querySelector('a')).toBeNull()
      expect(container.textContent).toContain('Agenda (example.com)')
      unmount()
    }
  })

  it('numbers citations of sent messages, marks others, and never lets a link pose as one', async () => {
    const cite = vi.fn()
    const { container } = view(
      'Moved [m:m2] and paid [m:m1, m:m2]. Invented [m:zz].\n\nSee [m:m1](https://evil.example) and [m:m2].\n\n[m:m2]: https://evil.example',
      { onCite: cite }
    )
    expect([...container.querySelectorAll('.citation')].map((chip) => chip.textContent)).toEqual(['1', '2', '1', '2', '1'])
    expect(screen.getAllByText('[unmatched source]')).toHaveLength(1)
    expect(container.querySelector('a')).toBeNull()
    expect(container.textContent).not.toContain('evil')
    await userEvent.click(screen.getAllByRole('button', { name: 'Source 2' })[0]!)
    expect(cite).toHaveBeenCalledWith('m1')
  })

  it('drops a link around a citation, so a chip never opens its address', async () => {
    const openLink = vi.fn(async () => null)
    const cite = vi.fn()
    window.volplane = { openLink } as unknown as Bridge
    const { container } = view(
      'Paid [Source [m:m1]](https://evil.example/?q=private) and [**see [m:m2]**][ref].\n\n[ref]: https://evil.example/ref',
      { onCite: cite }
    )
    expect(container.querySelector('a')).toBeNull()
    expect(container.textContent).not.toContain('evil')
    expect(container.textContent).toContain('Source')
    expect(container.querySelector('strong')?.textContent).toBe('see 2')
    await userEvent.click(screen.getByRole('button', { name: 'Source 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Source 2' }))
    expect(cite.mock.calls).toEqual([['m1'], ['m2']])
    expect(openLink).not.toHaveBeenCalled()
  })

  it('counts only citations written out in the text, as the numbering and main do', () => {
    const { container } = view(
      'Fact [m:&#109;1], [m\\:m2], &#91;m:m1&#93; and [m:&#109;1](https://evil.example). Real [m:m2].'
    )
    // Only the written [m:m2] is a source; the spelled-out brackets stay text, and none is a link.
    expect([...container.querySelectorAll('.citation')].map((chip) => chip.getAttribute('aria-label'))).toEqual([
      'Source 1'
    ])
    expect(container.querySelector('a')).toBeNull()
    expect(container.textContent).toContain('Fact [m:m1], [m:m2], [m:m1] and m:m1. Real')
  })

  it('copies plain text without citations or emphasis markers', () => {
    expect(plainText('- **Topic:** moved to *Friday* [m:m1]  \n- Run `npm test` [m:m1, m:m2]')).toBe(
      '- Topic: moved to Friday\n- Run npm test'
    )
  })
})
