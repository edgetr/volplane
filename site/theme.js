// Every page loads this in <head>: Volplane defaults to the dark obsidian cockpit
// unless the visitor explicitly chose light mode. OS and device flags are set before
// paint so nothing flashes.
;(() => {
  const root = document.documentElement
  let chosen = null
  try {
    chosen = localStorage.getItem('volplane-theme')
  } catch {}
  const active = chosen === 'light' ? 'light' : 'dark'
  root.dataset.theme = active
  root.dataset.shown = active
  const platform = `${navigator.userAgentData?.platform ?? ''} ${navigator.platform ?? ''}`
  if (/win/i.test(platform) || /windows/i.test(navigator.userAgent)) root.dataset.os = 'windows'
  // A phone or tablet can run neither build: the pages offer the link instead. An iPad's Safari
  // says Macintosh, but a Mac has no touch screen.
  const agent = navigator.userAgent
  if (/android|iphone|ipad|ipod/i.test(agent) || (/macintosh/i.test(agent) && navigator.maxTouchPoints > 0))
    root.dataset.device = 'phone'
})()

document.addEventListener('DOMContentLoaded', () => {
  const root = document.documentElement
  const isMac = root.dataset.os !== 'windows'
  const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches

  const syncThemeButton = () => {
    const button = document.getElementById('theme')
    if (!button) return
    const isDark = root.dataset.shown === 'dark'
    button.setAttribute('aria-label', isDark ? 'Switch to light theme' : 'Switch to dark theme')
    button.setAttribute('aria-pressed', String(!isDark))
  }

  const toggleTheme = () => {
    const next = root.dataset.shown === 'dark' ? 'light' : 'dark'
    root.dataset.theme = next
    root.dataset.shown = next
    try {
      localStorage.setItem('volplane-theme', next)
    } catch {}
    syncThemeButton()
    document.dispatchEvent(new CustomEvent('volplane:theme', { detail: { theme: next } }))
  }

  syncThemeButton()
  document.getElementById('theme')?.addEventListener('click', toggleTheme)

  // A download started: the next step shows beside the button that started it.
  document.addEventListener('click', (event) => {
    const link = event.target.closest?.('a[href*="/releases/latest/download/"]')
    const place = link?.closest('.m-cta, .get-in')
    const next = place?.querySelector('[data-next]')
    if (!next) return
    next.hidden = false
    const file = next.querySelector('[data-file]')
    if (file) file.textContent = link.pathname.split('/').pop()
    const note = place.querySelector('.m-note')
    if (note) note.hidden = true
  })

  // The phone note's button hands this page's address to the phone's share sheet, or copies it.
  for (const button of document.querySelectorAll('[data-share]')) {
    const url = 'https://volplane.me'
    if (!navigator.share && !navigator.clipboard) continue
    button.hidden = false
    if (!navigator.share) button.textContent = 'Copy link'
    button.addEventListener('click', () => {
      if (navigator.share) navigator.share({ title: 'Volplane', url }).catch(() => {})
      else navigator.clipboard.writeText(url).then(() => (button.textContent = 'Link copied'), () => {})
    })
  }

  // Quick Jump Palette (Cmd+K / Ctrl+K / / outside inputs) available on every page.
  const isTypingTarget = (target) => {
    if (!target || !(target instanceof Element)) return false
    if (target.isContentEditable) return true
    return Boolean(target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'))
  }

  const isHomePage = () => !!document.querySelector('.m-hero')

  const base = document.querySelector('link[href$="flight.css"]').href.replace(/flight.css$/, '')
  const getCommands = () => {
    const isDark = root.dataset.shown === 'dark'
    return [
      {
        id: 'inbox',
        group: 'Sections',
        title: 'Inbox',
        detail: 'Try the sample inbox',
        hint: 'Section',
        keywords: 'inbox mail desk hero cockpit priority waiting shortcuts j k e z',
        href: base + 'index.html#inbox',
        hash: '#inbox'
      },
      {
        id: 'workflows',
        group: 'Sections',
        title: 'Workflows',
        detail: 'Ask AI, Splits & Noise, and 10s Undo',
        hint: 'Section',
        keywords: 'workflows ask ai splits noise undo send delay showcase tabs',
        href: base + 'index.html#workflows',
        hash: '#workflows'
      },
      {
        id: 'privacy',
        group: 'Sections',
        title: 'Privacy',
        detail: 'Where your mail goes',
        hint: 'Section',
        keywords: 'privacy open source local gpl github security data servers',
        href: base + 'index.html#privacy',
        hash: '#privacy'
      },
      {
        id: 'docs',
        group: 'Navigate',
        title: 'Docs',
        detail: 'Get help using Volplane',
        hint: '/docs',
        keywords: 'docs documentation guide manual setup help',
        href: base + 'docs.html'
      },
      {
        id: 'shortcuts',
        group: 'Navigate',
        title: 'Keyboard shortcuts',
        detail: 'Complete Mac and Windows key reference',
        hint: '/docs/shortcuts',
        keywords: 'keyboard shortcuts keys bindings mac windows reference',
        href: base + 'docs/shortcuts.html'
      },
      {
        id: 'download',
        group: 'Navigate',
        title: 'Download',
        detail: 'Installers for Mac (Apple silicon) and Windows',
        hint: '/download',
        keywords: 'download install dmg exe mac windows release',
        href: base + 'download.html'
      },
      {
        id: 'github',
        group: 'Navigate',
        title: 'GitHub',
        detail: 'Public GPL-3.0 repository at edgetr/volplane',
        hint: 'External',
        keywords: 'github source code repository open source gpl issues',
        href: 'https://github.com/edgetr/volplane',
        external: true
      },
      {
        id: 'theme',
        group: 'Appearance',
        title: isDark ? 'Switch to light theme' : 'Switch to dark theme',
        detail: isDark ? 'Use light mode' : 'Use dark mode',
        hint: 'Theme',
        keywords: 'toggle theme dark light mode appearance switch color',
        action: toggleTheme
      }
    ]
  }

  const trigger = document.getElementById('cmd-trigger')
  trigger?.setAttribute('aria-label', isMac ? 'Jump ⌘K' : 'Jump Ctrl K')
  trigger?.setAttribute('aria-keyshortcuts', isMac ? 'Meta+k' : 'Control+k')

  const backdrop = document.createElement('div')
  backdrop.className = 'palette-backdrop'
  backdrop.id = 'cmd-palette'
  backdrop.hidden = true

  const dialog = document.createElement('div')
  dialog.className = 'palette'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', 'Quick jump palette')

  const head = document.createElement('div')
  head.className = 'palette-head'

  const iconSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  iconSvg.setAttribute('class', 'palette-search-icon')
  iconSvg.setAttribute('viewBox', '0 0 20 20')
  iconSvg.setAttribute('aria-hidden', 'true')
  const iconCircle = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
  iconCircle.setAttribute('cx', '8.5')
  iconCircle.setAttribute('cy', '8.5')
  iconCircle.setAttribute('r', '5.5')
  const iconPath = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  iconPath.setAttribute('d', 'M13 13l4 4')
  iconSvg.append(iconCircle, iconPath)

  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'palette-input'
  input.id = 'palette-input'
  input.setAttribute('aria-label','Find a page or action')
  input.placeholder = 'Jump to a section, page, or action…'
  input.setAttribute('autocomplete', 'off')
  input.setAttribute('spellcheck', 'false')
  input.setAttribute('role', 'combobox')
  input.setAttribute('aria-expanded', 'true')
  input.setAttribute('aria-controls', 'palette-list')
  input.setAttribute('aria-autocomplete', 'list')

  const escChip = document.createElement('button')
  escChip.type = 'button'
  escChip.className = 'palette-esc'
  escChip.textContent = 'Esc'
  escChip.setAttribute('aria-label', 'Close quick jump palette')

  head.append(iconSvg, input, escChip)

  const list = document.createElement('div')
  list.className = 'palette-list'
  list.id = 'palette-list'
  list.setAttribute('role', 'listbox')
  list.setAttribute('aria-label', 'Commands')

  const foot = document.createElement('div')
  foot.className = 'palette-foot'

  const footLeft = document.createElement('div')
  footLeft.className = 'palette-hints'
  const addHint = (key, label) => {
    const span = document.createElement('span')
    const kbd = document.createElement('kbd')
    kbd.textContent = key
    span.append(kbd, document.createTextNode(` ${label}`))
    footLeft.append(span)
  }
  addHint('↑↓', 'Move')
  addHint('↵', 'Open')
  addHint('Esc', 'Close')

  const footRight = document.createElement('span')
  footRight.className = 'palette-brand'
  footRight.textContent = isMac ? '⌘K anywhere' : 'Ctrl+K anywhere'
  foot.append(footLeft, footRight)

  dialog.append(head, list, foot)
  backdrop.append(dialog)
  document.body.append(backdrop)

  let open = false
  let filtered = []
  let activeIndex = 0
  let previousFocus = null

  const renderList = () => {
    const query = input.value.trim().toLowerCase()
    const terms = query ? query.split(/\s+/) : []
    const all = getCommands()
    filtered = all.filter((cmd) => {
      if (!terms.length) return true
      const hay = `${cmd.title} ${cmd.detail} ${cmd.group} ${cmd.keywords}`.toLowerCase()
      return terms.every((term) => hay.includes(term))
    })

    if (query) {
      const rank = cmd => cmd.title.toLowerCase().includes(query) ? 0 : 1
      filtered.sort((a,b) => rank(a) - rank(b))
    }
    if (activeIndex >= filtered.length) activeIndex = 0
    list.textContent = ''

    if (!filtered.length) {
      const empty = document.createElement('div')
      empty.className = 'palette-empty'
      empty.textContent = `No matches for “${input.value.trim()}”`
      list.append(empty)
      input.removeAttribute('aria-activedescendant')
      return
    }

    let lastGroup = null
    filtered.forEach((cmd, index) => {
      if (cmd.group !== lastGroup) {
        lastGroup = cmd.group
        const heading = document.createElement('div')
        heading.className = 'palette-group'
        heading.textContent = cmd.group
        list.append(heading)
      }

      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'palette-item'
      item.id = `palette-opt-${cmd.id}`
      item.setAttribute('role', 'option')
      item.setAttribute('aria-selected', String(index === activeIndex))
      item.dataset.index = String(index)

      const copy = document.createElement('span')
      copy.className = 'palette-item-copy'
      const title = document.createElement('span')
      title.className = 'palette-item-title'
      title.textContent = cmd.title
      const detail = document.createElement('span')
      detail.className = 'palette-item-detail'
      detail.textContent = cmd.detail
      copy.append(title, detail)

      const hint = document.createElement('span')
      hint.className = 'palette-item-hint'
      hint.textContent = cmd.hint

      item.append(copy, hint)
      list.append(item)
    })

    const activeCmd = filtered[activeIndex]
    if (activeCmd) input.setAttribute('aria-activedescendant', `palette-opt-${activeCmd.id}`)
  }

  const updateSelection = (nextIndex) => {
    if (!filtered.length) return
    activeIndex = (nextIndex + filtered.length) % filtered.length
    const options = list.querySelectorAll('.palette-item')
    options.forEach((opt, i) => {
      const on = i === activeIndex
      opt.setAttribute('aria-selected', String(on))
      if (on) {
        input.setAttribute('aria-activedescendant', opt.id)
        opt.scrollIntoView({ block: 'nearest' })
      }
    })
  }

  const closePalette = (restoreFocus = true) => {
    if (!open) return
    open = false
    backdrop.hidden = true
    delete root.dataset.palette
    trigger?.setAttribute('aria-expanded', 'false')
    if (restoreFocus && previousFocus instanceof HTMLElement && document.contains(previousFocus)) {
      previousFocus.focus({ preventScroll: true })
    }
    previousFocus = null
  }

  const execute = (cmd) => {
    if (!cmd) return
    if (cmd.action) {
      cmd.action()
      closePalette(true)
      return
    }
    if (cmd.hash && isHomePage()) {
      closePalette(false)
      const target = document.querySelector(cmd.hash)
      if (target) {
        target.classList.add('shown')
        history.replaceState(null, '', cmd.hash)
        target.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' })
        if (target instanceof HTMLElement) {
          target.setAttribute('tabindex', '-1')
          target.focus({ preventScroll: true })
        }
      }
      return
    }
    closePalette(false)
    if (cmd.external) {
      window.open(cmd.href, '_blank', 'noopener,noreferrer')
    } else {
      location.href = cmd.href
    }
  }

  const openPalette = () => {
    if (open) return
    previousFocus = document.activeElement
    open = true
    input.value = ''
    activeIndex = 0
    renderList()
    backdrop.hidden = false
    root.dataset.palette = 'open'
    trigger?.setAttribute('aria-expanded', 'true')
    input.focus()
  }

  trigger?.addEventListener('click', () => {
    if (open) closePalette(true)
    else openPalette()
  })

  escChip.addEventListener('click', () => closePalette(true))

  backdrop.addEventListener('mousedown', (event) => {
    if (event.target === backdrop) closePalette(true)
  })

  input.addEventListener('input', () => {
    activeIndex = 0
    renderList()
  })

  list.addEventListener('mousemove', (event) => {
    const item = event.target.closest?.('.palette-item')
    if (!item) return
    const idx = Number(item.dataset.index)
    if (!Number.isNaN(idx) && idx !== activeIndex) updateSelection(idx)
  })

  list.addEventListener('click', (event) => {
    const item = event.target.closest?.('.palette-item')
    if (!item) return
    const idx = Number(item.dataset.index)
    if (!Number.isNaN(idx) && filtered[idx]) execute(filtered[idx])
  })

  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
      event.preventDefault()
      if (document.activeElement === input) escChip.focus()
      else input.focus()
      return
    }
    if (event.key === 'Enter' && event.target === escChip) return
    if (event.key === 'Escape') {
      event.preventDefault()
      closePalette(true)
      return
    }
    if (event.key === 'ArrowDown' || (event.ctrlKey && event.key.toLowerCase() === 'n')) {
      event.preventDefault()
      updateSelection(activeIndex + 1)
      return
    }
    if (event.key === 'ArrowUp' || (event.ctrlKey && event.key.toLowerCase() === 'p')) {
      event.preventDefault()
      updateSelection(activeIndex - 1)
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      updateSelection(0)
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      updateSelection(filtered.length - 1)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (filtered[activeIndex]) execute(filtered[activeIndex])
    }
  })

  document.addEventListener('keydown', (event) => {
    if (event.isComposing) return
    const altGr = event.ctrlKey && event.altKey
    const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
    if (!altGr && mod && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      if (open) closePalette(true)
      else openPalette()
      return
    }
    if (open) {
      if (event.key === 'Escape') {
        event.preventDefault()
        closePalette(true)
      }
      return
    }
    if (
      event.key === '/' &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !isTypingTarget(event.target)
    ) {
      event.preventDefault()
      openPalette()
    }
  })
})
