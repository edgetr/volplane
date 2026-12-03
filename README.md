# Volplane

A keyboard-first Gmail client for macOS and Windows, inspired by Superhuman, with optional AI that runs on your own API key or your ChatGPT plan.

Download it from [volplane.me](https://volplane.me). Volplane is open source under the [GNU General Public License v3](LICENSE); contributions are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md).

Status: 1.0.0 and the versions after it are released, with each version's notes in [docs/releases](docs/releases/). The [implementation plan](docs/implementation/README.md) tracks what is accepted and what still waits for checks only the maintainer can run.

## Stack

Electron + React + strict TypeScript, SQLite (better-sqlite3 + FTS5) for the local cache, `safeStorage` for credentials (Keychain on macOS, DPAPI on Windows), Gmail REST (several Gmail accounts, each with its own session), and AI on the user's ChatGPT plan (Sign in with ChatGPT) or their own key (OpenAI, Anthropic, OpenRouter), streamed directly from the user's computer. No hosted backend.

## Build it yourself

You don't need the download from volplane.me: you can build Volplane from this repository and use it as your own. A copy you build signs in to Gmail through **your own** Google Cloud project, keeps its data apart from an installed official Volplane, and never updates itself (build it again to update). Sign in with ChatGPT and API keys work the same as in the official app.

### 1. Install the tools

- **macOS:** a Mac with Apple silicon, [Node.js](https://nodejs.org/) 22.22.3 or newer, and Git (`xcode-select --install` installs it).
- **Windows:** 64-bit Windows 10 or later, [Node.js](https://nodejs.org/) 22.22.3 or newer, [Git](https://git-scm.com/download/win), [Python 3](https://www.python.org/downloads/), and the [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with "Desktop development with C++".

### 2. Get the code

```sh
git clone https://github.com/edgetr/volplane.git
cd volplane
npm ci
```

### 3. Make your own Google client

Volplane reads Gmail through a Google **Desktop** OAuth client. This repository holds none: the official builds' client is the maintainer's and isn't shared, so you make one in your own Google account. It is free.

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a project (any name).
2. In **APIs & Services → Library**, find **Gmail API** and choose **Enable**.
3. Open **Google Auth Platform** (the OAuth consent screen) and choose **Get started**: give the app a name, your email as support and contact address, and **External** as the audience.
4. In **Data Access**, choose **Add or remove scopes** and add `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile` and `https://www.googleapis.com/auth/gmail.modify`. Save.
5. In **Audience**, under **Test users**, add every Gmail address you will use in Volplane.
6. In **Clients**, choose **Create client**, pick **Desktop app** as the type, then **Download JSON**. Save the file **outside** the `volplane` folder, for example `~/volplane-google/client.json` on a Mac or `C:\Users\you\volplane-google\client.json` on Windows. Keep it private: it is your app's identity at Google.

While the project's audience is in **Testing**, Google ends each sign-in after about seven days and Volplane asks you to reconnect. To stop that, choose **Publish app** in **Audience**: Google then shows an "unverified app" screen at sign-in (choose Advanced, then continue), which is fine for your own use by up to 100 people.

### 4. Build it

The Google client is built into the app, so point the build at your file. On a Mac:

```sh
VOLPLANE_GOOGLE_CLIENT="$HOME/volplane-google/client.json" npm run package:mac
npm run harden:mac
```

This makes `release/mac-arm64/Volplane.app`. `harden:mac` locks down Electron's debugging entry points and signs the app on your Mac, which macOS needs to show Volplane's notifications. Copy the app to Applications; if the official Volplane is installed there too, rename yours first (for example `Volplane Self-Built.app`). The first time it opens, macOS asks for access to its Keychain item: choose Always Allow. It asks again after each rebuild.

On Windows, in Command Prompt:

```bat
set VOLPLANE_GOOGLE_CLIENT=C:\Users\you\volplane-google\client.json
npm run package:win
npm run harden:win
```

This makes the folder `release\win-unpacked`. Move it wherever you keep apps and open `Volplane.exe` inside it (pin it to Start or the taskbar if you like).

Your copy keeps its mail and sign-ins in `Volplane Self-Built` (in `~/Library/Application Support/` on a Mac, `%LOCALAPPDATA%` on Windows), never in the official app's folder, so both can be installed side by side.

### 5. Update it

```sh
git pull
npm ci
```

Then run step 4 again. Your sign-ins and mail stay.

### Or let your coding agent do it

Copy this into Claude Code, Codex, or another coding agent running on your computer. It does the terminal work and walks you through the parts only you can do in Google Cloud Console.

```text
Set up Volplane (https://github.com/edgetr/volplane), an open-source Gmail client, built from source for me to use every day on this computer.

1. Check that this computer can build it: macOS on Apple silicon, or 64-bit Windows 10+. Make sure Node.js 22.22.3 or newer and Git are installed; on Windows also Python 3 and the Visual Studio Build Tools with "Desktop development with C++". Tell me what is missing and how to install it before going on.
2. Clone the repository into a folder I agree to, and run `npm ci`.
3. Read the "Build it yourself" section of its README.md and follow it. Step 3 there (my own Google Cloud project and Desktop OAuth client) happens in my browser: walk me through it one screen at a time, wait for me after each step, and ask me where I saved the client JSON. That file must stay outside the repository; never commit, copy into the repo, print or upload it.
4. Build with VOLPLANE_GOOGLE_CLIENT pointing at my file, harden it, and put the app where I can open it (Applications on a Mac, renaming it if the official Volplane is already there; a folder I choose on Windows).
5. Open it once and tell me what to expect: the Keychain prompt on a Mac, Google's sign-in, and that my copy keeps its data in "Volplane Self-Built".
6. Write down for me the exact commands to update it later.

Don't change Volplane's code, don't create accounts or spend money for me, and don't use anyone else's Google client.
```

## Fork it or contribute

- **Contribute:** read [CONTRIBUTING.md](CONTRIBUTING.md). Bug fixes are welcome any time; features start as a discussion. Security problems go through [SECURITY.md](SECURITY.md), never a public issue.
- **Fork:** you're free to under the GPL. Give your fork its own name and icon (the Volplane name and logo aren't part of the licence), use your own Google Cloud project, and, if you publish builds with updates, point `build.publish` in `package.json` and `REPO` in `scripts/release.mjs` at your repository, use your own signing identity (`IDENTITY` in `scripts/release.mjs`), and make your own update signing key (its public half replaces `PRODUCTION_KEY` in `src/main/update-signature.ts`). Agents working in this repository follow [AGENTS.md](AGENTS.md).

## Development

For working on Volplane rather than just using it:

```sh
VOLPLANE_GOOGLE_CLIENT=/path/outside/repo/client.json npm run dev
npm run typecheck
npm test
npm run test:native
npm run test:desktop
```

A development run uses the `Volplane Self-Built` folder unless `VOLPLANE_USER_DATA` names another (it must be outside the checkout). Without a Google client the app runs but says it has none. `npm run test:desktop` drives the unhardened build; `VOLPLANE_EXECUTABLE=/abs/path/Volplane.app/Contents/MacOS/Volplane npm run test:desktop` runs it against a packaged app. The macOS Keychain helper in `build/keychain/` is a prebuilt binary, built from `native/keychain/main.swift` by `native/keychain/build.sh`; only official releases use it. `npm run release` publishes official builds and needs the maintainer's signing identity, Google client and update key.

## Using it

Volplane reads Gmail only: adding an account is signing in with Google, and several Gmail accounts can sit side by side. After sign-in the list details of the whole Inbox and the last 12 months download in the background (the activity button says how far it is); a message's body downloads when you open it, or ahead of time for the conversations around the one selected. Lists scroll as far as the mail goes, without Load more.

- Every build embeds a Google **Desktop** OAuth client from a JSON kept outside the checkout (see [Build it yourself](#3-make-your-own-google-client)); the maintainer's `npm run release` uses the production client from the Cloud project `volplane`. Credentials and the owner-only SQLite cache of the official app live in `~/Library/Application Support/Volplane/` on macOS, where the mailbox database relies on FileVault and Volplane says so when it's off, and in `%LOCALAPPDATA%\Volplane` on Windows, where Volplane encrypts the mailbox database itself.
- The official builds' Google project is In production but not yet verified by Google: users pass an unverified-app screen, up to 100 users in total. A project in Testing, like the one you make for your own build, expires refresh tokens after about seven days; reconnect when prompted.
- `J`/`K` move, Enter opens, Esc goes back, `E` archives, `R`/`⇧R`/`F` reply/reply all/forward, `C` composes, `/` searches, `Z` undoes, `⌘K` lists every command, `?` shows shortcuts. On Windows Ctrl stands in for ⌘.
- Undo send is a 10-second local delay before the mail provider is called. Reminders and send-later run only while Volplane is running and the computer is awake; missed deadlines show as overdue and need an explicit resume.
- AI is optional and uses your ChatGPT plan (Continue with ChatGPT) or your own OpenAI, Anthropic or OpenRouter API key, stored encrypted by the Keychain on macOS or DPAPI on Windows ([Step 16](docs/implementation/step_16.md), [ai-providers](docs/agents/ai-providers.md)). Mail goes to the provider when you ask, or, with Draft replies turned on, for new mail that may want a reply. OpenRouter's free router runs at zero cost.
- Volplane AI can attach files from folders you allow, writes in the style you use with each person, and hands coding tasks to your own Claude Code or Codex. Every send, draft, attachment and task waits for your click on its card.

## Docs

- [AGENTS.md](AGENTS.md) — agent rules and the map to the full rules in [docs/agents](docs/agents/) (stack, architecture, invariants).
- [Implementation plan](docs/implementation/README.md) — 16 steps, acceptance criteria and process.
- [Edgetr design language](docs/design/DESIGN.md) — shared design principle, Volplane tokens, signatures and writing rules.
- [Google verification plan](docs/research/google-verification-2026-10-17.md) — production Cloud project ownership, restricted-scope verification and CASA, client types, and the owner/agent checklist up to Sync.
- [Superhuman reference](docs/research/superhuman-reference.md), [integrations and stack](docs/research/integrations-and-stack.md), [frontend field guide](docs/design/frontend-guide.html).

## Licence

Copyright © 2026 Gökay Ege Süren. Volplane is free software under the [GNU General Public License, version 3](LICENSE). Third-party code it adapts is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The Volplane name and logo are not covered by the licence: a fork should use its own.
