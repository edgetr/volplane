// The download page. Runs in <head>, so the visitor's system is known before anything is drawn:
// html[data-os] picks which download leads. Mac when it can't tell, including phones.
;(() => {
  const agent = navigator.userAgent
  const platform = `${navigator.userAgentData?.platform ?? ''} ${navigator.platform ?? ''}`
  let os = 'mac'
  if (/android|iphone|ipad|ipod/i.test(agent)) os = 'mac'
  else if (/win/i.test(platform) || /windows/i.test(agent)) os = 'windows'
  else if (/linux|cros|x11/i.test(`${platform} ${agent}`)) os = 'linux'
  document.documentElement.dataset.os = os
})()

document.addEventListener('DOMContentLoaded', () => {
  // The released version, from the public releases repository. The link itself always points at
  // the newest release, so the page works the same when this can't be read.
  fetch('https://api.github.com/repos/edgetr/volplane/releases/latest', {
    headers: { Accept: 'application/vnd.github+json' }
  })
    .then((response) => (response.ok ? response.json() : null))
    .then((release) => {
      const version = /^v?(\d+\.\d+\.\d+)$/.exec(release?.tag_name ?? '')?.[1]
      if (!version) return
      // A version can reach macOS before Windows; until its Windows build is out, the release
      // carries the previous Windows installer and its notes say which version that is.
      const windows = /Windows stays on (\d+\.\d+\.\d+)/.exec(release?.body ?? '')?.[1] ?? version
      for (const element of document.querySelectorAll('[data-version]')) {
        element.textContent = `Version ${element.dataset.version === 'windows' ? windows : version}. `
      }
    })
    .catch(() => {})
})
