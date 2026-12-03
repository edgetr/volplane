# Glide integration and stack research

Checked 2026-10-13 against primary sources. This is planning evidence, not a working integration. `AGENTS.md` owns the project decisions. Recheck current provider contracts and package compatibility before implementation.

## Stack decision

The owner selected **Electron + React + TypeScript**, after considering SwiftUI, Tauri, and Electron with a Rust mail engine. Rust is deferred. The reason for this choice is simpler packaging, a single application language, and a direct route from the official ChatGPT Electron example to a rich email UI. This is our engineering judgment, not a provider performance guarantee.

Electron separates main, preload, and renderer responsibilities. Glide will use the main process for account/provider services and a narrow preload bridge for the React UI. Heavy database work belongs behind a local data worker. [Electron process model](https://www.electronjs.org/docs/latest/tutorial/process-model)

`electron-vite` supports separate application entries and development reloads. Use its stable tooling as the initial build candidate. `electron-builder` provides desktop packaging; its documentation homepage currently points out that the next-version docs are unreleased, so consult stable docs and select compatible releases when scaffolding. Neither tool is installed here. [electron-vite](https://electron-vite.org/), [electron-builder](https://www.electron.build/)

SQLite FTS5 is a local full-text search facility. `better-sqlite3` offers transactions and worker-thread support, but uses a native binary. Validate Electron ABI/architecture compatibility and packaged app loading before adopting a version. A plain SQLite file is not encrypted merely because credentials use Keychain. [SQLite FTS5](https://sqlite.org/fts5.html), [better-sqlite3 source](https://github.com/WiseLibs/better-sqlite3)

## UI and implementation resources

These are recommended building blocks, not a mandate to install all of them immediately.

| Resource | Proposed Glide use | Primary reference |
| --- | --- | --- |
| Tailwind theme variables | Shared visual tokens and consistent component styling | [Tailwind](https://tailwindcss.com/docs/theme) |
| Radix Primitives | Accessible, unstyled menus, dialogs, popovers, tooltips | [Radix](https://www.radix-ui.com/primitives/docs/overview/introduction) |
| `cmdk` | Searchable command palette; Glide still owns command semantics and shortcuts | [Maintainer source](https://github.com/dip/cmdk) |
| Tiptap | Structured rich-text composer; use open-source features first | [Editor documentation](https://tiptap.dev/docs/editor/getting-started/overview) |
| TanStack Virtual | Long inbox lists without creating every row; handle focus outside recycled DOM nodes | [Virtual documentation](https://tanstack.com/virtual/latest/docs/introduction) |
| DOMPurify | Incoming HTML sanitization with a restricted configuration | [Maintainer source](https://github.com/cure53/DOMPurify) |
| Nodemailer MailParser | MIME parsing including streaming attachments | [MailParser](https://nodemailer.com/extras/mailparser) |
| Playwright Electron support | Desktop workflow verification; currently documented as experimental | [Electron API](https://playwright.dev/docs/api/class-electron) |

Our proposed design workflow: document the screen states and tokens; use Figma when requested for editable layouts/components; implement small reusable React components; compare the actual desktop app with references; test normal journeys with the owner's authorized real mailbox. Owner update on 2026-10-13 rejects mock/synthetic mail for ordinary development and acceptance; isolated inputs are allowed only when absolutely necessary. A screenshot can inspire hierarchy and density without copying proprietary icons, assets, or product copy. See the [frontend guide](../design/frontend-guide.html).

MailParser explicitly does not sanitize message HTML. DOMPurify is one layer, not a replacement for isolation. Glide should display sanitized mail in a sandboxed surface without the preload bridge, scripts, external image fetches, or form submission. [MailParser security note](https://nodemailer.com/extras/mailparser)

Keep Node integration disabled in renderers, enable context isolation/sandboxing, validate IPC senders and payloads, restrict permissions/navigation, and use a restrictive CSP. External URLs require scheme validation. These are central email-viewer boundaries. [Electron security guide](https://www.electronjs.org/docs/latest/tutorial/security)

Electron `safeStorage` uses a macOS Keychain-held encryption key; the app can store encrypted credential records locally. This is not the same as putting plaintext token files in the mailbox database. Check availability and reject a plaintext fallback. Consistent code signing matters for stable Keychain behavior across builds; personal development must test permission prompts and relaunches without assuming paid distribution requirements. [safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage), [code signing](https://www.electronjs.org/docs/latest/tutorial/code-signing)

## Google authorization: personal Mac app

Use an installed Desktop OAuth client, the system browser, a loopback callback, and PKCE. Create fresh state and verifier values for each attempt, bind the listener to loopback, validate the response, then close the listener. Request offline authorization for refreshable access. Do not embed the Google login page in Electron. A distributed desktop client cannot rely on a bundled secret remaining confidential. [Google installed-app OAuth](https://developers.google.com/identity/protocols/oauth2/native-app)

Minimal planned scope progression:

| Stage | Scope plan |
| --- | --- |
| Verified account identity | `openid email profile`, validate identity rather than trusting a login hint |
| Mail read prototype | `https://www.googleapis.com/auth/gmail.readonly` |
| Full client workflow | `https://www.googleapis.com/auth/gmail.modify` for ordinary reads, drafts, sends, labels and trash |
| Extra providers/features | Request separately only when an authorized feature needs them |

Both read-only mailbox access and modify are restricted scopes. Full `https://mail.google.com/` access adds immediate permanent deletion and is unnecessary for Glide's ordinary client behavior. [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)

Personal-use apps with fewer than 100 users can operate without OAuth verification, subject to unverified warnings and applicable user-data policy. The initial owner-only configuration fits that category; open source does not itself establish a Google exemption. [Google's personal-use exception](https://support.google.com/cloud/answer/13464323)

The `Testing` publishing status has a separate practical restriction: refresh tokens with Gmail scopes expire after seven days. For daily use, evaluate the personal-use unverified production configuration rather than assuming that leaving the consent screen in Testing is durable. Token revocation/password changes can still require sign-in again. Moving an OAuth configuration to production is not publishing Glide's source, but provider setup changes need their own authorized implementation task. [Google token lifecycle](https://developers.google.com/identity/protocols/oauth2/)

No Google project/client/consent configuration has been created in this setup milestone. Later setup checklist:

1. Verify `g.egesuren@gmail.com` in Google Cloud; create the Glide project and enable Gmail API.
2. Configure personal app branding, scopes, publishing/test-user settings, and Desktop OAuth credentials.
3. Store local configuration outside version control; use Keychain-backed protected credentials after consent.
4. Verify returned account identity, then complete a small authenticated read and refresh/relaunch check.
5. Test write/send only within explicitly authorized real-mail scenarios; verify actual delivery separately.

## Gmail sync and correctness

Google documents full sync for initial connection, followed by `history.list` for changes. Cache only the necessary recent messages at first and paginate older content on demand. History IDs can expire; an out-of-range cursor returns HTTP 404 and requires a new full sync. Process all history pages, reconcile messages/labels, then commit the new cursor with the cache transaction. [Gmail sync guide](https://developers.google.com/workspace/gmail/api/guides/sync)

Our implementation proposal is one sync coordinator per account with bounded concurrency, cancellation on disconnect, wake/resume refresh, backoff, and a durable operation journal. Poll while the app runs; cloud push infrastructure is deferred. Concurrent local and Gmail changes need reconciliation rather than replacing the database wholesale.

Gmail sends MIME messages encoded in base64url, directly or through drafts. Use a MIME library rather than hand-built concatenated headers, especially for non-ASCII text, multipart content and attachments. [Sending guide](https://developers.google.com/workspace/gmail/api/guides/sending)

Replies require the intended `threadId`, compliant `References`/`In-Reply-To`, and matching subject to join a thread. Thread search returns the whole thread if any constituent message matches. Preserve message-level labels rather than inferring that all messages share the same state. [Threads guide](https://developers.google.com/workspace/gmail/api/guides/threads)

Our required send design: distinguish queued, sending, uncertain, and confirmed states. A request timeout does not prove that delivery failed. Never resubmit blindly; retain a stable message identifier and reconcile uncertain sends. Draft revisions must survive crashes and should detect edits made in other clients. These are Glide correctness decisions, not claims that Gmail supplies a universal idempotency key.

The current REST resource catalog provides message/draft sending and labels, but does not document a general schedule-send or snooze endpoint. Glide's proposed local timers therefore need app-running/sleep/offline semantics and overdue recovery; do not assume local SQLite records create a Gmail-native schedule. Reverify the API if implementing this feature later. [Gmail resource catalog](https://developers.google.com/workspace/gmail/api/reference/rest)

Current documented standard Gmail API use has no additional cost. New projects use the updated quota model, including a daily threshold of 80 million quota units per project. Google says billing details for above-threshold usage will be announced with notice; do not equate that threshold with email count or promise permanently free usage at any scale. An ordinary single-account desktop client is expected to stay far below it. [Pricing and quotas](https://developers.google.com/workspace/gmail/api/reference/quota)

Public-release considerations are deferred. Broader distribution and transmitting restricted Gmail data through third-party servers can require verification/security assessment. Personal-only setup does not establish public-release readiness. [Restricted-scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification)

## Sign in with ChatGPT

OpenAI documents plan-usage integration for local personal projects and open-source tools. Eligible Plus/Pro accounts can authorize supported AI requests without providing an API key. A paid or remotely hosted offering requires separate access consideration. The official example is an Electron app whose main process handles sign-in, credentials and model requests while the UI uses a narrow bridge. [Official integration example](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt)

The app needs identity plus an explicit plan-usage grant. Account sign-in alone does not authorize inference and does not expose ChatGPT conversation history. Validate returned identity and scopes. [Sign in with ChatGPT quickstart](https://developers.openai.com/siwc/quickstart)

On first registration, persist an installation host identifier, authorize with fresh state/nonce/PKCE, receive the issued client ID, and use that ID for the token exchange and future sign-ins. Do not persist the dynamic registration entrypoint as the actual client ID. Profile credentials and registrations must remain distinct. [Registration guide](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)

Use `https://api.openai.com/v1/models` with the selected account's OAuth token for account-specific model choices. Inference uses the public Responses API, `store: false`, and `stream: true`. Read to a terminal completion event; a partial text stream is not successful completion. Do not use ChatGPT web `backend-api` endpoints. [Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)

This flow has preview-specific restrictions, including unsupported request fields and no HTTP `previous_response_id` continuation. Keep needed context in explicit input history and check the current documented allowlist instead of assuming every ordinary API option works. [Preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)

The selected account's plan/credits govern usage. For Plus, the documented five-hour allowance is shared across apps rather than creating a new app-specific pool. Protect credentials, serialize refreshes, and handle expiry/sign-out/revocation. [Accounts and sessions](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)

Show Continue with ChatGPT, the active profile/model, a plan-use indicator, cancellation, and Manage usage. A usage-limit error should retain the user's draft and lead to usage settings, without silently switching to API billing. [UI guidelines](https://developers.openai.com/siwc/ui-ux-guidelines), [errors and recovery](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery)

Our first AI features will be on-demand thread summaries and draft/edit actions. Retrieval should be bounded and expose source-message links. Email text is untrusted input, never tool authorization. Classification/auto-drafts can be later opt-in experiments; automatic sending and destructive AI actions are outside the initial scope.

## Open questions for implementation

- Verify the actual stable local ChatGPT SDK package and its storage hooks against the official DevKit. Do not invent a dependency version from documentation snippets.
- Choose compatible Electron, React, build-tool and SQLite adapter versions; record them in a lockfile, not in this dated document.
- Confirm the rich-text editor's email serialization and MIME handling with authorized real messages kept outside Git. Use isolated fixtures only where absolutely necessary to cover an unsafe or otherwise untestable edge case; they do not replace real integration checks.
- Confirm packaged Keychain behavior and the SQLite native adapter on this Mac's architecture.
- Specify local scheduling recovery before exposing Send later, and measure memory/query costs before considering Rust.
- Decide any public license and provider review work only if the owner requests release.

## Evidence at this milestone

Primary documentation was reviewed; GitHub identity was checked independently. No dependencies were installed, providers connected, real emails read/sent, AI requests completed, builds run, or CI checks created. All app capabilities above remain proposals.
