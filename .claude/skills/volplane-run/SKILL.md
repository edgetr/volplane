---
name: volplane-run
description: Launch, drive and screenshot the Volplane Electron app (dev server, packaged build, or Playwright-driven) with the right user data. Use when asked to run, start, try or screenshot Volplane, or to confirm a change works in the real app rather than only in tests.
---

# Running Volplane

Volplane works on the owner's real development mailbox. Pick the user-data directory deliberately before launching, because every mode below can sync, change labels and send real mail.

## Choose the user data

| Profile | How | Use for |
| --- | --- | --- |
| Owner's live profile | the installed release; `~/Library/Application Support/Volplane/` (a dev run or `package:mac` build with no override uses `Volplane Self-Built/` instead, and can't read the release's credentials) | only when the owner asks to use their own app state |
| Private copy | `VOLPLANE_USER_DATA=/abs/path/outside/repo` | automated runs, screenshots and anything that writes |
| Empty profile | `VOLPLANE_USER_DATA` set to a new empty `0700` directory | onboarding, signed-out and no-key states |

To make a private copy, quit Volplane first so SQLite is not mid-write. Then run:

```sh
dest="$HOME/Library/Application Support/Glide-Personal-Implementation/userdata-$(date +%Y%m%d)"
mkdir -m 700 "$dest" && cp -Rp "$HOME/Library/Application Support/Volplane/." "$dest/"
```

The copy holds the real Google credentials and AI keys, but since 0.5.1 only a release-signed Volplane can read their Keychain password (see `src/main/auth/AGENTS.md`): a dev run or a `package:mac` build finds them unreadable and needs Reconnect in the copy. Treat the copy as the real account: mail sent from it is real.

- `VOLPLANE_USER_DATA` must be absolute and outside the checkout, or main throws.
- The single-instance lock lives in user data, so a run on a copy can sit beside the owner's open app. A second run on the same profile quits immediately.
- `VOLPLANE_DEV_MAILBOX=<address>` pins the Google sign-in hint in development builds.

## Launch modes

- **Dev, hot reload:** `npm run dev`. Fine for UI iteration, but not evidence for packaged behavior.
- **Packaged:** `npm run package:mac`, which produces `release/mac-arm64/Volplane.app`. Launch it with `open`, or drive the binary at `release/mac-arm64/Volplane.app/Contents/MacOS/Volplane`. The packaged build is the only proof that native SQLite and packaging work.
- **Driven by Playwright:** follow the pattern in `tests/live/*.mjs`:

  ```js
  import { _electron as electron } from '@playwright/test'
  const app = await electron.launch({
    executablePath: 'release/mac-arm64/Volplane.app/Contents/MacOS/Volplane',
    args: [],
    env: { ...process.env, VOLPLANE_USER_DATA: data },
  })
  const page = await app.firstWindow()
  await page.waitForSelector('[data-thread]')
  ```

  `window.volplane.snapshot({})` returns the renderer's view model, for example `status.account.id`.
- **Desktop test suite:** `npm run test:desktop`. Add `VOLPLANE_EXECUTABLE=<abs path to the binary>` to run it against the packaged app.

`npm run harden:mac` writes Electron fuses that disable inspection. Playwright cannot drive a hardened build, so automated evidence comes from the unhardened build of the same asar. Harden only for the owner's daily-use or signing checks.

## Screenshots and evidence

- Save captures of real mail outside Git: under the evidence root `~/Library/Application Support/Glide-Personal-Implementation/step_XX/`, files mode `0600`. Never put them in the repo or in shareable docs.
- For shareable images, omit or redact mail content rather than inventing messages.
- Check both light and dark, and drive journeys from the keyboard (`J`/`K`, Enter, `E`, `⌘K`), since that is how the app is meant to be used.
