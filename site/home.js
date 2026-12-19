// Homepage interactions: dark speed inbox cockpit (J/K/E/R/Z + splits),
// wide 3-tab workflow showcase (Ask AI, Splits & Noise, 10s Undo), and non-blank reveals.
;(() => {
  'use strict'
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  if (!still) document.documentElement.classList.add('motion')

  const isTypingTarget = (target) => {
    if (!target || !(target instanceof Element)) return false
    if (target.isContentEditable) return true
    return Boolean(target.closest('input, textarea, select, summary, a, button, [contenteditable=""], [contenteditable="true"]'))
  }

  let lightTimer = null
  const light = (name) => {
    document.querySelectorAll('.shortcuts dt').forEach((row) => row.classList.toggle('live', row.dataset.live === name))
    document.querySelectorAll('.ck-btn').forEach((btn) => btn.classList.toggle('live', btn.dataset.ck === name))
    clearTimeout(lightTimer)
    if (name) {
      lightTimer = setTimeout(() => {
        document.querySelectorAll('.shortcuts dt.live, .ck-btn.live').forEach((el) => el.classList.remove('live'))
      }, 650)
    }
  }

  const reveal = () => {
    const nodes = [...document.querySelectorAll('.reveal')]
    if (still || !nodes.length) {
      nodes.forEach((node) => node.classList.add('shown'))
      return
    }
    const showVisible = () => {
      const limit = window.innerHeight + 160
      for (const node of nodes) {
        if (node.classList.contains('shown')) continue
        if (node.getBoundingClientRect().top <= limit) node.classList.add('shown')
      }
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          entry.target.classList.add('shown')
          observer.unobserve(entry.target)
        }
      },
      { rootMargin: '140px 0px 140px 0px', threshold: 0.01 }
    )
    nodes.forEach((node) => observer.observe(node))
    showVisible()
    addEventListener('hashchange', () => {
      nodes.forEach((node) => node.classList.add('shown'))
    })
    addEventListener('scroll', showVisible, { passive: true })
  }

  const inbox = () => {
    const band = document.querySelector('.m-band')
    const cockpit = band?.querySelector('.cockpit')
    if (!band || !cockpit) return

    const splitTabs = [...cockpit.querySelectorAll('[data-split-tab]')]
    const splitLists = Object.fromEntries(
      [...cockpit.querySelectorAll('[data-split-list]')].map((ul) => [ul.dataset.splitList, ul])
    )
    const posEl = cockpit.querySelector('[data-cockpit-pos]')
    const msgEl = cockpit.querySelector('[data-cockpit-msg]')
    const replyBar = cockpit.querySelector('[data-cockpit-reply]')
    const replyTo = cockpit.querySelector('[data-reply-to]')
    const replySubj = cockpit.querySelector('[data-reply-subj]')
    const replyClose = cockpit.querySelector('[data-reply-close]')

    const splitLabels = { priority: 'Priority', other: 'Other', waiting: 'Waiting' }
    const archivedBySplit = { priority: [], other: [], waiting: [] }
    let activeSplit = 'priority'

    let inboxVisible = true
    let keyboardVisible = false
    let archiving = false

    const activeList = () => splitLists[activeSplit]
    const rows = () => [...(activeList()?.querySelectorAll('.mail-row') ?? [])]
    const current = () => {
      const all = rows()
      const idx = all.findIndex((row) => row.classList.contains('selected'))
      return idx >= 0 ? idx : 0
    }

    const updateCounts = () => {
      for (const [key, ul] of Object.entries(splitLists)) {
        const badge = cockpit.querySelector(`[data-split-count="${key}"]`)
        if (badge) badge.textContent = String(ul.querySelectorAll('.mail-row').length)
      }
    }

    const updateStatus = (text) => {
      const all = rows()
      const idx = current()
      if (posEl) posEl.textContent = all.length ? `${idx + 1} / ${all.length}` : '0 / 0'
      if (msgEl && text !== undefined) msgEl.textContent = text
    }

    const closeReply = () => {
      if (replyBar) replyBar.hidden = true
    }

    const select = (index, statusText) => {
      const all = rows()
      if (!all.length) {
        updateStatus(statusText ?? 'Inbox zero')
        return
      }
      const next = (index + all.length) % all.length
      all.forEach((row, i) => row.classList.toggle('selected', i === next))
      if (replyBar && !replyBar.hidden) {
        const row = all[next]
        if (replyTo) replyTo.textContent = `Reply to ${row.dataset.sender ?? ''}`
        if (replySubj) replySubj.textContent = `Re: ${row.dataset.subject ?? ''}`
      }
      updateStatus(statusText ?? splitLabels[activeSplit])
    }

    const switchSplit = (name) => {
      if (!splitLists[name]) return

      activeSplit = name
      closeReply()
      splitTabs.forEach((tab) => {
        const on = tab.dataset.splitTab === name
        tab.setAttribute('aria-selected', String(on))
        tab.tabIndex = on ? 0 : -1
      })
      for (const [key, ul] of Object.entries(splitLists)) {
        ul.hidden = key !== name
      }
      const all = rows()
      const idx = all.findIndex((row) => row.classList.contains('selected'))
      select(idx >= 0 ? idx : 0, splitLabels[name])
    }

    const archive = async () => {
      if (archiving) return
      const list = activeList()
      const split = activeSplit
      const all = rows()
      if (!list || !all.length) {
        updateStatus('All caught up — press Z to undo')
        return
      }
      const index = current()
      const row = all[index]
      if (!row || row.classList.contains('leaving')) return
      archiving = true
      closeReply()
      light('e')
      row.classList.add('leaving')
      await wait(still ? 0 : 220)
      row.classList.remove('leaving', 'selected')
      const sender = row.dataset.sender ?? 'Conversation'
      row.remove()
      archivedBySplit[split].push({ row, index, sender })
      updateCounts()
      if (split === activeSplit) select(Math.min(index, rows().length - 1), rows().length ? `Marked done: ${sender}` : 'All caught up — press Z to undo')
      archiving = false
    }

    const undo = () => {
      const stack = archivedBySplit[activeSplit]
      const last = stack?.pop()
      const list = activeList()
      if (!last || !list) {
        updateStatus('Nothing to undo')
        return
      }
      light('z')
      const all = rows()
      const before = all[Math.min(last.index, all.length)]
      list.insertBefore(last.row, before ?? null)
      updateCounts()
      select(Math.min(last.index, rows().length - 1), `Restored: ${last.sender}`)
    }

    const openReply = () => {
      const row = rows()[current()]
      if (!row || !replyBar) return
      light('r')
      if (replyTo) replyTo.textContent = `Reply to ${row.dataset.sender ?? ''}`
      if (replySubj) replySubj.textContent = `Re: ${row.dataset.subject ?? ''}`
      replyBar.hidden = false
      updateStatus(`Replying to ${row.dataset.sender ?? ''}`)
    }

    const step = (by) => {
      light('move')
      select(current() + by, splitLabels[activeSplit])
    }

    splitTabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => switchSplit(tab.dataset.splitTab))
      tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
        event.preventDefault()
        const dir = event.key === 'ArrowRight' ? 1 : -1
        const nextTab = splitTabs[(idx + dir + splitTabs.length) % splitTabs.length]
        switchSplit(nextTab.dataset.splitTab)
        nextTab.focus()
      })
    })

    cockpit.addEventListener('click', (event) => {
      const row = event.target.closest?.('.mail-row')
      if (row && activeList()?.contains(row)) {

        const idx = rows().indexOf(row)
        if (idx >= 0) select(idx, splitLabels[activeSplit])
        return
      }
      const ck = event.target.closest?.('[data-ck]')
      if (!ck) return

      const action = ck.dataset.ck
      if (action === 'move') step(1)
      else if (action === 'e') archive()
      else if (action === 'r') openReply()
      else if (action === 'z') undo()
    })

    replyClose?.addEventListener('click', () => {

      closeReply()
      updateStatus(splitLabels[activeSplit])
    })

    const isCockpitInteractive = () => inboxVisible || keyboardVisible

    addEventListener('keydown', (event) => {
      if (document.documentElement.dataset.palette === 'open') return
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.key === 'Escape' && replyBar && !replyBar.hidden) {
        event.preventDefault()
        closeReply()
        updateStatus(splitLabels[activeSplit])
        return
      }
      if (isTypingTarget(event.target) && !cockpit.contains(event.target)) return
      if (!isCockpitInteractive()) return

      const key = event.key.toLowerCase()
      const focusedInside = cockpit.contains(document.activeElement)
      if (key === 'j' || (focusedInside && event.key === 'ArrowDown')) {
        event.preventDefault()

        step(1)
      } else if (key === 'k' || (focusedInside && event.key === 'ArrowUp')) {
        event.preventDefault()

        step(-1)
      } else if (key === 'e') {
        event.preventDefault()

        archive()
      } else if (key === 'r') {
        event.preventDefault()

        openReply()
      } else if (key === 'z') {
        event.preventDefault()

        undo()
      }
    })

    updateCounts()
    updateStatus(splitLabels[activeSplit])

    const kbSection = document.getElementById('keyboard')
    new IntersectionObserver(
      ([entry]) => {
        inboxVisible = entry.isIntersecting
      },
      { threshold: 0.12 }
    ).observe(band)

    if (kbSection) {
      new IntersectionObserver(
        ([entry]) => {
          keyboardVisible = entry.isIntersecting
        },
        { threshold: 0.1 }
      ).observe(kbSection)
    }

    if (!still) {
      const rect = band.getBoundingClientRect()
      inboxVisible = rect.top < window.innerHeight && rect.bottom > 0
    }
  }

  const workflows = () => {
    const section = document.getElementById('workflows')
    if (!section) return

    const tabs = [...section.querySelectorAll('[data-wf-tab]')]
    const panels = Object.fromEntries(
      [...section.querySelectorAll('[data-wf-panel]')].map((panel) => [panel.dataset.wfPanel, panel])
    )

    let activeName = 'ask'
    let inView = false
    let runToken = null

    const runAsk = async (panel, { live, final }) => {
      const parts = [...panel.querySelectorAll('.type')]
      const cites = [...panel.querySelectorAll('.cite')]
      const card = panel.querySelector('.ask-card')
      const badge = panel.querySelector('[data-ask-badge]')
      if (badge && !timer && !draft.isContentEditable) badge.textContent = 'Draft'
      // Populate full answer immediately so Ask AI never appears blank, then briskly accent cites + draft card.
      parts.forEach((part) => (part.textContent = part.dataset.text ?? ''))
      if (final) {
        cites.forEach((cite) => cite.classList.add('on'))
        card?.classList.add('on')
        return
      }
      cites.forEach((cite) => cite.classList.remove('on'))
      card?.classList.remove('on')
      await wait(120)
      for (const cite of cites) {
        if (!live()) return
        cite.classList.add('on')
        await wait(90)
      }
      if (!live()) return
      await wait(80)
      card?.classList.add('on')
    }

    const runSplits = async (panel, { live, final }) => {
      const rows = [...panel.querySelectorAll('.srow')]
      const tabEls = Object.fromEntries([...panel.querySelectorAll('.tab')].map((tab) => [tab.dataset.tab, tab]))
      const counts = { inbox: 5, team: 1, receipts: 2, noise: 6 }
      const showCounts = () =>
        Object.entries(counts).forEach(([name, n]) => {
          const b = tabEls[name]?.querySelector('b')
          if (b) b.textContent = String(n)
        })
      rows.forEach((row) => row.classList.remove('gone', 'lit'))
      Object.values(tabEls).forEach((t) => t.classList.remove('bump'))
      showCounts()
      if (final) return
      await wait(450)
      for (const row of rows.filter((item) => item.dataset.to)) {
        if (!live()) return
        row.classList.add('lit')
        await wait(440)
        if (!live()) return
        row.classList.add('gone')
        counts.inbox--
        counts[row.dataset.to]++
        showCounts()
        tabEls[row.dataset.to]?.classList.add('bump')
        await wait(360)
        tabEls[row.dataset.to]?.classList.remove('bump')
        await wait(220)
      }
    }

    const runUndo = async (panel, { live, final }) => {
      const bar = panel.querySelector('.sending')
      const label = bar?.querySelector('.sending-label')
      const chip = bar?.querySelector('[data-undo-btn]')
      if (!bar || !label || !chip) return

      const reset = () => {
        bar.classList.remove('undone')
        chip.classList.remove('pressed')
        chip.textContent = 'Undo'
        chip.disabled = false
        bar.dataset.sec = '10'
        label.textContent = ''
        label.append(document.createTextNode('Sending in '))
        const b = document.createElement('b')
        b.className = 'secs'
        b.textContent = '10'
        label.append(b, document.createTextNode('s'))
      }

      reset()
      if (final) return
      for (let s = 10; s >= 1 && live(); s--) {
        if (bar.classList.contains('undone')) return
        const b = label.querySelector('b')
        if (b) b.textContent = String(s)
        bar.dataset.sec = String(s - 1)
        await wait(1000)
      }
      if (!live() || bar.classList.contains('undone')) return
      bar.classList.add('undone')
      chip.textContent = 'Done'
      chip.disabled = true
      label.textContent = 'Preview complete.'
    }

    const runners = { ask: runAsk, splits: runSplits, undo: runUndo }

    const startSpecimen = (name) => {
      if (runToken) runToken.on = false
      const panel = panels[name]
      const fn = runners[name]
      if (!panel || !fn) return
      if (still && name !== 'undo') {
        fn(panel, { live: () => false, final: true })
        return
      }
      const token = { on: true }
      runToken = token
      fn(panel, { live: () => token.on && activeName === name, final: false })
    }

    const activateTab = (name, focusTab = false) => {
      if (!panels[name]) return
      activeName = name
      tabs.forEach((tab) => {
        const on = tab.dataset.wfTab === name
        tab.setAttribute('aria-selected', String(on))
        tab.tabIndex = on ? 0 : -1
        if (on && focusTab) tab.focus()
      })
      for (const [key, panel] of Object.entries(panels)) {
        const on = key === name
        panel.classList.toggle('active', on)
        if (on) {
          panel.removeAttribute('aria-hidden')
          panel.removeAttribute('inert')
        } else {
          panel.setAttribute('aria-hidden', 'true')
          panel.setAttribute('inert', '')
        }
      }
      if (inView || still) startSpecimen(name)
    }

    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => activateTab(tab.dataset.wfTab, false))
      tab.addEventListener('keydown', (event) => {
        let next = null
        if (event.key === 'ArrowRight') next = (idx + 1) % tabs.length
        else if (event.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length
        else if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = tabs.length - 1
        if (next === null) return
        event.preventDefault()
        activateTab(tabs[next].dataset.wfTab, true)
      })
    })

    // A self-contained text editor for the fictional draft. No network access.
    const draft = section.querySelector('[data-demo-text]')
    const edit = section.querySelector('[data-ask-edit]')
    const preview = section.querySelector('[data-ask-send]')
    const badge = section.querySelector('[data-ask-badge]')
    let timer
    function finishEditing() {
      draft.contentEditable = 'false'
      edit.textContent = 'Edit draft'
      badge.textContent = 'Draft'
      preview.disabled = !draft.innerText.trim()
    }
    edit.addEventListener('click', () => {
      if (draft.isContentEditable) return finishEditing()
      draft.contentEditable = 'plaintext-only'
      draft.setAttribute('aria-label', 'Edit the sample reply')
      edit.textContent = 'Done'
      badge.textContent = 'Editing draft'
      preview.disabled = true
      draft.focus()
    })
    preview.addEventListener('click', () => {
      const stop = () => {
        clearInterval(timer)
        timer = null
        preview.textContent = 'Preview send'
        edit.disabled = false
      }
      if (timer) {
        stop()
        badge.textContent = 'Saved to drafts'
        return
      }
      let seconds = 10
      badge.textContent = 'Sending in 10s'
      edit.disabled = true
      preview.textContent = 'Undo'
      timer = setInterval(() => {
        seconds--
        if (seconds > 0) badge.textContent = 'Sending in ' + seconds + 's'
        else {
          stop()
          badge.textContent = 'Preview complete'
        }
      }, 1000)
    })
    addEventListener('keydown', event => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'z') return
      if (!inView || activeName !== 'undo' || document.documentElement.dataset.palette === 'open' || event.target.isContentEditable || event.target.matches('input, textarea')) return
      const undo = section.querySelector('[data-undo-btn]')
      if (!undo.disabled) {
        event.preventDefault()
        undo.click()
      }
    })
    section.querySelector('[data-undo-btn]')?.addEventListener('click', (event) => {
      const bar = section.querySelector('.sending')
      const label = bar?.querySelector('.sending-label')
      const btn = event.currentTarget
      if (!bar || !label) return
      if (runToken) runToken.on = false
      bar.classList.add('undone')
      if (btn instanceof HTMLButtonElement) {
        btn.textContent = 'Saved'
        btn.disabled = true
      }
      label.textContent = 'Not sent. Back in Drafts.'
    })
    section.querySelectorAll('[data-replay]').forEach((btn) => {
      btn.addEventListener('click', () => startSpecimen(btn.dataset.replay))
    })

    // Support legacy and direct section hashes (#ask, #sorted, #splits, #undo)
    const syncHash = () => {
      const h = location.hash.replace('#', '')
      if (h === 'ask') {
        activateTab('ask')
        section.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' })
      } else if (h === 'sorted' || h === 'splits') {
        activateTab('splits')
        section.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' })
      } else if (h === 'undo') {
        activateTab('undo')
        section.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' })
      }
    }
    addEventListener('hashchange', syncHash)

    if (still) {
      inView = true
      activateTab('ask')
      syncHash()
      return
    }

    new IntersectionObserver(
      ([entry]) => {
        const was = inView
        inView = entry.isIntersecting
        if (inView && !was) startSpecimen(activeName)
        else if (!inView && runToken) runToken.on = false
      },
      { threshold: 0.15 }
    ).observe(section)

    // Populate initial state so the first panel is never blank before scroll.
    const initialAsk = panels.ask
    if (initialAsk) runAsk(initialAsk, { live: () => false, final: true })
    syncHash()
  }

  const start = () => {
    reveal()
    inbox()
    workflows()
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
  else start()
})()
