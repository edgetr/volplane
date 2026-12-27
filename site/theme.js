// Every page loads this in <head>: Volplane defaults to dark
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
  // A phone or tablet can run neither build: the pages offer the link instead. An iPad's Safari
  // says Macintosh, but a Mac has no touch screen.
  const agent = navigator.userAgent
  if (/android|iphone|ipad|ipod/i.test(agent) || (/macintosh/i.test(agent) && navigator.maxTouchPoints > 0))
    root.dataset.device = 'phone'
  else if (/win/i.test(platform) || /windows/i.test(agent)) root.dataset.os = 'windows'
  else if (/linux|cros|x11/i.test(`${platform} ${agent}`)) root.dataset.os = 'linux'
  else root.dataset.os = 'mac'
})()

document.addEventListener('DOMContentLoaded', () => {
  const root = document.documentElement
  const isMac = root.dataset.os !== 'windows' && !/linux|cros|x11/i.test(navigator.userAgent)
  const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches

  // The guide directory can put more than twenty links before the article.
  const main = document.querySelector('main')
  if (main) {
    main.id ||= 'main'
    main.tabIndex = -1
    const skip = document.createElement('a')
    skip.className = 'skip-link'
    skip.href = '#' + main.id
    skip.textContent = 'Skip to content'
    document.body.prepend(skip)
  }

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

  // The installer link leaves the site. We can name the file, but cannot observe the transfer.
  document.addEventListener('click', (event) => {
    const link = event.target.closest?.('a[href*="/releases/latest/download/"]')
    const place = link?.closest('.m-cta, .get-in')
    const next = place?.querySelector('[data-next]')
    if (!next) return
    next.hidden = false
    const file = next.querySelector('[data-file]')
    if (file) file.textContent = link.pathname.split('/').pop()
  })

  // The phone note's button hands this page's address to the phone's share sheet, or copies it.
  for (const button of document.querySelectorAll('[data-share]')) {
    const url = 'https://volplane.me/download'
    const share = typeof navigator.share === 'function'
    const copy = typeof navigator.clipboard?.writeText === 'function'
    const status = document.createElement('span')
    status.className = 'share-status'
    status.setAttribute('role', 'status')
    button.after(status)
    // Download already names this address. On Home, keep it selectable
    // even in browsers where neither handoff is possible.
    const fallback = (message) => {
      status.textContent = message
      if (!button.closest('.get-in')) {
        const address = document.createElement('span')
        address.className = 'share-url'
        address.textContent = url.slice('https://'.length)
        status.append(address)
      }
    }
    if (!share && !copy) {
      fallback('')
      continue
    }
    button.hidden = false
    button.textContent = share ? 'Share link' : 'Copy link'
    let pending = false
    button.addEventListener('click', async () => {
      if (pending) return
      pending = true
      button.setAttribute('aria-disabled', 'true')
      status.textContent = ''
      try {
        if (share) await navigator.share({ title: 'Volplane', url })
        else {
          await navigator.clipboard.writeText(url)
          status.textContent = 'Link copied'
        }
      } catch (error) {
        if (!share || error?.name !== 'AbortError')
          fallback(share ? 'Couldn’t share the link. ' : 'Couldn’t copy the link. ')
      } finally {
        pending = false
        button.removeAttribute('aria-disabled')
      }
    })
  }

  // Site search (Cmd+K / Ctrl+K / / outside inputs) available on every page.
  const isTypingTarget = (target) => {
    if (!target || !(target instanceof Element)) return false
    if (target.isContentEditable) return true
    return Boolean(target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'))
  }

  const isHomePage = () => !!document.querySelector('.m-hero')

  const base = document.querySelector('link[href$="flight.css"]').href.replace(/flight.css$/, '')
  const guides = [
    ['getting-started', 'Getting started', 'install sign in google cloud project credentials first sync'],
    ['inbox', 'Inbox and triage', 'mark done undo labels waiting unread reading'],
    ['reminders', 'Reminders and send later', 'snooze schedule timers'],
    ['search', 'Search', 'syntax operators offline'],
    ['writing', 'Writing and sending', 'compose reply attachments signatures snippets outbox'],
    ['accounts', 'Accounts', 'add remove reconnect all inboxes'],
    ['splits', 'Splits and Noise', 'tabs sorting cleanup'],
    ['ai', 'Set up AI', 'chatgpt api key openai anthropic openrouter model'],
    ['ask-ai', 'Ask AI', 'summarize draft replies writing style coding agents'],
    ['shortcuts', 'Keyboard shortcuts', 'keys bindings mac windows'],
    ['settings', 'Settings', 'theme density zoom notifications'],
    ['mac-and-windows', 'Mac and Windows', 'requirements updates uninstall'],
    ['privacy-and-data', 'Your data', 'privacy storage delete'],
    ['support', 'Support', 'help contact fixes release notes']
  ]
  const getCommands = () => [
    { id: 'demo', title: 'Demo', keywords: 'inbox sample try', href: base + 'index.html#inbox', hash: '#inbox' },
    { id: 'download', title: 'Download', keywords: 'install dmg exe mac windows', href: base + 'download.html' },
    { id: 'guides', title: 'All guides', keywords: 'docs documentation help manual', href: base + 'docs.html' },
    ...guides.map(([page, title, keywords]) => ({ id: page, title, keywords: `${keywords} guide docs`, href: `${base}docs/${page}.html` })),
    { id: 'privacy', title: 'Privacy policy', keywords: 'data security servers', href: base + 'privacy.html' },
    { id: 'terms', title: 'Terms of service', keywords: 'legal license', href: base + 'terms.html' },
    { id: 'github', title: 'GitHub', keywords: 'source code repository open source gpl issues', href: 'https://github.com/edgetr/volplane', external: true },
    {
      id: 'theme',
      title: root.dataset.shown === 'dark' ? 'Switch to light theme' : 'Switch to dark theme',
      keywords: 'dark light mode appearance color',
      action: toggleTheme
    }
  ]

  const trigger = document.getElementById('cmd-trigger')
  const shortcut = trigger?.querySelector('.cmd-key')
  if (shortcut && !isMac) shortcut.textContent = 'Ctrl K'
  trigger?.setAttribute('aria-label', isMac ? 'Search the site ⌘K' : 'Search the site Ctrl K')
  trigger?.setAttribute('aria-keyshortcuts', isMac ? 'Meta+k' : 'Control+k')

  const backdrop = document.createElement('div')
  backdrop.className = 'palette-backdrop'
  backdrop.id = 'cmd-palette'
  backdrop.hidden = true

  const dialog = document.createElement('div')
  dialog.className = 'palette'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', 'Search the site')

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
  input.setAttribute('aria-label', 'Search the site')
  input.placeholder = 'Search the site'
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
  escChip.setAttribute('aria-label', 'Close search')

  head.append(iconSvg, input, escChip)

  const list = document.createElement('div')
  list.className = 'palette-list'
  list.id = 'palette-list'
  list.setAttribute('role', 'listbox')
  list.setAttribute('aria-label', 'Pages')

  const empty = document.createElement('div')
  empty.className = 'palette-empty'
  empty.setAttribute('role', 'status')
  dialog.append(head, list, empty)
  backdrop.append(dialog)
  document.body.append(backdrop)

  let open = false
  let filtered = []
  let activeIndex = 0
  let previousFocus = null

  const renderList = () => {
    list.scrollTop = 0
    const query = input.value.trim().toLowerCase()
    const terms = query ? query.split(/\s+/) : []
    const all = getCommands()
    filtered = all.filter((cmd) => {
      if (!terms.length) return true
      const hay = `${cmd.title} ${cmd.keywords}`.toLowerCase()
      return terms.every((term) => hay.includes(term))
    })

    if (query) {
      const rank = cmd => cmd.title.toLowerCase().includes(query) ? 0 : 1
      filtered.sort((a,b) => rank(a) - rank(b))
    }
    if (activeIndex >= filtered.length) activeIndex = 0
    list.textContent = ''

    if (!filtered.length) {
      empty.textContent = `No matches for “${input.value.trim()}”`
      input.removeAttribute('aria-activedescendant')
      return
    }
    empty.textContent = ''

    filtered.forEach((cmd, index) => {
      const item = document.createElement('button')
      item.type = 'button'
      item.tabIndex = -1
      item.className = 'palette-item'
      item.id = `palette-opt-${cmd.id}`
      item.setAttribute('role', 'option')
      item.setAttribute('aria-selected', String(index === activeIndex))
      item.dataset.index = String(index)

      item.textContent = cmd.title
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
    closePalette(!!cmd.external)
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
    backdrop.hidden = false
    renderList()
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
    if (event.isComposing || event.keyCode === 229) return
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
    if (event.isComposing || event.keyCode === 229) return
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
