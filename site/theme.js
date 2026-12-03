// Every page loads this in <head>: the theme chosen with the top bar's switch (or the system's)
// and the visitor's system are set before anything is drawn, so neither flashes.
;(() => {
  const root = document.documentElement
  let chosen = null
  try {
    chosen = localStorage.getItem('volplane-theme')
  } catch {}
  if (chosen === 'light' || chosen === 'dark') root.dataset.theme = chosen
  root.dataset.shown = chosen ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  const platform = `${navigator.userAgentData?.platform ?? ''} ${navigator.platform ?? ''}`
  if (/win/i.test(platform) || /windows/i.test(navigator.userAgent)) root.dataset.os = 'windows'
  // A phone or tablet can run neither build: the pages offer the link instead. An iPad's Safari
  // says Macintosh, but a Mac has no touch screen.
  const agent = navigator.userAgent
  if (/android|iphone|ipad|ipod/i.test(agent) || (/macintosh/i.test(agent) && navigator.maxTouchPoints > 0))
    root.dataset.device = 'phone'
})()

// The switch: light or dark, kept for the next visit.
document.addEventListener('DOMContentLoaded', () => {
  const root = document.documentElement
  document.getElementById('theme')?.addEventListener('click', () => {
    const next = root.dataset.shown === 'dark' ? 'light' : 'dark'
    root.dataset.theme = next
    root.dataset.shown = next
    try {
      localStorage.setItem('volplane-theme', next)
    } catch {}
  })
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
})
