// Motion restored from the homepage on main: the inbox list steps and archives,
// and the Ask, sort, and undo specimens play while they are on screen.
// No flight engraving, keycaps, or install theater.
;(() => {
  'use strict'
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  if (!still) document.documentElement.classList.add('motion')

  const light = (name) => {
    document.querySelectorAll('.shortcuts dt').forEach((row) => row.classList.toggle('live', row.dataset.live === name))
  }

  const reveal = () => {
    const nodes = [...document.querySelectorAll('.reveal')]
    if (still || !nodes.length) {
      nodes.forEach((node) => node.classList.add('shown'))
      return
    }
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        entry.target.classList.add('shown')
        observer.unobserve(entry.target)
      }
    }, { threshold: 0.18 })
    nodes.forEach((node) => observer.observe(node))
  }

  const inbox = () => {
    const band = document.querySelector('.m-band')
    const list = band?.querySelector('.mail')
    if (!band || !list) return
    const rows = () => [...list.querySelectorAll('li')]
    const archived = []
    let held = false
    let seen = false
    const select = (index) => {
      const all = rows()
      if (!all.length) return
      const next = (index + all.length) % all.length
      all.forEach((row, i) => row.classList.toggle('selected', i === next))
    }
    const current = () => rows().findIndex((row) => row.classList.contains('selected'))
    const archive = async () => {
      const index = current()
      const row = rows()[index]
      if (!row || row.classList.contains('leaving')) return
      light('e')
      row.classList.add('leaving')
      await wait(still ? 0 : 280)
      row.classList.remove('leaving', 'selected')
      archived.push({ row, index })
      list.appendChild(row)
      select(Math.min(index, rows().length - 1))
    }
    const undo = () => {
      const last = archived.pop()
      if (!last) return
      light('z')
      const all = rows()
      const before = all[Math.min(last.index, all.length - 1)]
      list.insertBefore(last.row, before && before !== last.row ? before : list.firstChild)
      select(last.index)
    }
    const step = (by) => {
      light('move')
      select(current() + by)
    }
    addEventListener('keydown', (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.target.closest('input, textarea, summary, a, button')) return
      if (!seen) return
      const key = event.key
      if (!['j', 'k', 'e', 'z', 'ArrowDown', 'ArrowUp'].includes(key)) return
      event.preventDefault()
      held = true
      if (key === 'j' || key === 'ArrowDown') step(1)
      else if (key === 'k' || key === 'ArrowUp') step(-1)
      else if (key === 'e') archive()
      else if (key === 'z') undo()
    })
    const play = async () => {
      while (seen && !held && !still) {
        step(1)
        await wait(900)
        if (!seen || held) return
        step(1)
        await wait(900)
        if (!seen || held) return
        await archive()
        await wait(1100)
        if (!seen || held) return
        undo()
        await wait(1400)
      }
    }
    if (still) return
    new IntersectionObserver(([entry]) => {
      const was = seen
      seen = entry.isIntersecting
      if (seen && !was && !held) play()
    }, { threshold: 0.4 }).observe(band)
  }

  const specimen = (name, run) => {
    const node = document.querySelector(`[data-specimen='${name}']`)
    if (!node) return
    if (still) return void run(node, { live: () => false, final: true })
    let token = null
    new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && !token) {
        token = { on: true }
        ;(async () => {
          while (token?.on) await run(node, { live: () => token?.on, final: false })
        })()
      } else if (!entry.isIntersecting && token) {
        token.on = false
        token = null
      }
    }, { threshold: 0.35 }).observe(node)
  }

  const rail = () => {
    const links = [...document.querySelectorAll('.section-rail a')]
    const sections = links.map((link) => document.querySelector(link.getAttribute('href'))).filter(Boolean)
    if (!sections.length) return
    const mark = () => {
      const line = window.innerHeight * 0.34
      let current = sections[0]
      for (const section of sections) {
        if (section.getBoundingClientRect().top <= line) current = section
      }
      const atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4
      if (atEnd) current = sections.at(-1)
      for (const link of links) {
        const on = link.getAttribute('href') === `#${current.id}`
        if (on) link.setAttribute('aria-current', 'true')
        else link.removeAttribute('aria-current')
      }
    }
    mark()
    addEventListener('scroll', mark, { passive: true })
    addEventListener('resize', mark)
  }

  const start = () => {
    reveal()
    rail()
    inbox()

    specimen('ask', async (node, { live, final }) => {
      const parts = [...node.querySelectorAll('.type')]
      const cites = [...node.querySelectorAll('.cite')]
      const card = node.querySelector('.ask-card')
      parts.forEach((part) => (part.textContent = final ? part.dataset.text : ''))
      cites.forEach((cite) => cite.classList.toggle('on', final))
      card.classList.toggle('on', final)
      if (final) return
      light('ask')
      await wait(500)
      for (let i = 0; i < parts.length && live(); i++) {
        const text = parts[i].dataset.text
        for (let c = 1; c <= text.length && live(); c++) {
          parts[i].textContent = text.slice(0, c)
          await wait(18)
        }
        cites[i]?.classList.add('on')
        await wait(140)
      }
      if (!live()) return
      await wait(280)
      card.classList.add('on')
      await wait(3600)
    })

    specimen('sort', async (node, { live, final }) => {
      const rows = [...node.querySelectorAll('.srow')]
      const tabs = Object.fromEntries([...node.querySelectorAll('.tab')].map((tab) => [tab.dataset.tab, tab]))
      const counts = { inbox: 4, team: 1, receipts: 2, noise: 6 }
      const show = () => Object.entries(counts).forEach(([name, n]) => (tabs[name].querySelector('b').textContent = String(n)))
      rows.forEach((row) => {
        row.classList.remove('gone', 'lit')
        row.style.translate = ''
      })
      show()
      if (final) return
      await wait(700)
      for (const row of rows.filter((item) => item.dataset.to)) {
        if (!live()) return
        row.classList.add('lit')
        await wait(520)
        if (!live()) return
        row.classList.add('gone')
        const height = row.offsetHeight + 2
        let above = 0
        for (const other of rows) {
          if (other.classList.contains('gone')) above++
          else other.style.translate = `0 ${-above * height}px`
        }
        counts.inbox--
        counts[row.dataset.to]++
        show()
        tabs[row.dataset.to].classList.add('bump')
        await wait(380)
        tabs[row.dataset.to].classList.remove('bump')
        await wait(320)
      }
      await wait(2200)
    })

    specimen('undo', async (node, { live, final }) => {
      const bar = node.querySelector('.sending')
      const left = node.querySelector('.ring .left')
      const label = bar.querySelector('span:not(.m-chip)')
      const chip = bar.querySelector('.m-chip')
      const reset = () => {
        bar.classList.remove('undone')
        chip.classList.remove('pressed')
        label.innerHTML = 'Sending in <b class="secs">10</b>s'
        left.style.transition = 'none'
        left.style.strokeDashoffset = '0'
      }
      reset()
      if (final) return
      const total = 10
      for (let s = total; s >= 6 && live(); s--) {
        label.querySelector('b').textContent = String(s)
        left.style.transition = 'stroke-dashoffset 1s linear'
        left.style.strokeDashoffset = String(94.25 * (1 - (s - 1) / total))
        await wait(1000)
      }
      if (!live()) return
      light('z')
      chip.classList.add('pressed')
      await wait(160)
      chip.classList.remove('pressed')
      bar.classList.add('undone')
      label.textContent = 'Not sent. Back in Drafts.'
      left.style.transition = 'none'
      await wait(2600)
    })
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
  else start()
})()
