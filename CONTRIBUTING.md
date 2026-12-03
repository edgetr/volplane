# Contributing

Volplane is built and maintained by one person, so review time is the limit. Bug fixes are the most welcome contribution. For anything bigger, open an issue first and wait for a yes. A pull request for a feature nobody agreed to will probably be closed, however good it is.

## What gets merged

- **Bug fixes.** A crash, a regression, mail that shows or saves wrong, or a real performance problem. A small fix for an obvious bug needs no issue; for a larger one, link the issue that shows the bug.
- **Agreed features.** Only after an issue where the maintainer said yes.
- **Not taken:** new mail providers (Volplane is Gmail only), a hosted backend, telemetry or analytics, redesigns, and anything listed as out of scope in [project-and-stack](docs/agents/project-and-stack.md).

## Rules for a pull request

### One problem per PR

A second fix, a refactor or a cleanup goes in its own PR.

### Show that it works

"Tests pass" is not evidence on its own. Say what you checked and how:

- **UI changes:** before and after screenshots, plus a short video when motion or timing changed. Upload them to the PR; don't commit them.
- **Mail behaviour:** what you did in the app with your own Gmail account, and what Gmail showed afterwards.
- **Platforms:** Volplane ships for macOS and Windows, and every change is made for both. Say which one you ran it on. If a change could behave differently on the other, say so, so it can be checked there.

Never put real mail, addresses other than your own, tokens or keys in a PR, an issue or a screenshot. Crop or blur them.

### Run the checks

```sh
npm run typecheck
npm test
```

Run `npm run test:native` and `npm run test:desktop` too when you touch the main process, the database or the desktop shell. Don't add tests that only restate documentation or check cosmetic edits.

### Say which model wrote it

If a coding agent wrote any of the change, end the PR description with the model and the tool that ran it, for example `Written with Claude Opus 5.5 in Claude Code`. If the PR was all yours, write `Written by hand`. This helps review; it isn't a reason to close a PR. Agents working in this repository follow [AGENTS.md](AGENTS.md), and so should you: it holds the rules that keep mail safe.

### Keep it mergeable

Rebase on `main` when it conflicts. Every PR lands with Squash and merge, so its title becomes the commit message: write it as a plain sentence that says what changed for the user, for example `Keep a draft's attachments when it is opened in another window`.

## Where code lives

| Path | What it holds |
| --- | --- |
| `src/main/` | Electron's main process: windows, IPC, updates, startup and quit |
| `src/main/mail/` | Gmail: sync, drafts, sends, the operation journal, Undo, images and logos ([its guide](src/main/mail/AGENTS.md)) |
| `src/main/auth/` | Google sign-in and encrypted credentials: Keychain on macOS, DPAPI on Windows ([its guide](src/main/auth/AGENTS.md)) |
| `src/main/ai/` | Optional AI: providers, streaming, tools and approval cards ([its guide](src/main/ai/AGENTS.md)) |
| `src/main/agents/` | Handing coding tasks to the user's own coding agent |
| `src/data/` | The SQLite cache and its migrations |
| `src/preload/` | The narrow bridge between the windows and main |
| `src/renderer/` | The React UI |
| `src/shared/` | Types, schemas and commands used on both sides |
| `native/keychain/` | The macOS Keychain helper |
| `tests/` | Unit and UI tests (Vitest), native checks and desktop checks (Playwright); `tests/live/` drives a real mailbox |
| `scripts/` | Release, performance and Windows helpers |
| `site/` | volplane.me |
| `docs/agents/` | The full rules by area; [AGENTS.md](AGENTS.md) maps which file to read before changing what |
| `docs/design/DESIGN.md` | The design language every visible change follows |

Read the matching guide before you change an area. The rules there are why the app is safe with real mail: drafts are never lost, a send is never retried blindly, incoming HTML is isolated, and nothing is deleted permanently.

## Setup

Follow [Development in the README](README.md#development). To sign in you need your own Google Desktop OAuth client ([how](README.md#your-own-google-client)); the official builds' client isn't in this repository and isn't shared.

## Security

Don't open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).

## Licence, forks and the name

By contributing, you agree that your contribution is licensed under the [GNU General Public License, version 3](LICENSE), like the rest of Volplane.

The licence covers the code, not the Volplane name or logo. A fork is welcome, but it should use its own name and icon and make clear it isn't the official Volplane, and it needs its own Google Cloud project.
