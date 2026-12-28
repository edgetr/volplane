# Owner scope decisions

## 2026-10-14 — personal Gmail + useful AI

Glide is a private, keyboard-first macOS Gmail app with useful opt-in AI and Superhuman-inspired visuals under original Glide branding — not a literal Superhuman clone. One connected Gmail account, one Mac. No new paid services, subscriptions, billed APIs, purchased credits or hosting; AI uses only an existing eligible ChatGPT plan with no paid fallback. Open-source release is intended later and is not authorized now. The old 28-step/140-criteria/61-feature parity plan became 15 steps, 75 criteria and 34 active features.

## 2026-10-15 — accessibility excluded

Owner: “don't even spend time on any accessability stuff, I'll tell it if it's necessary.” No VoiceOver, assistive-technology, contrast or reduced-motion work, including at the end. S06-C03 was removed (not passed), leaving **74 criteria**. Keyboard commands, visible focus, themes, density, zoom and layout stay mandatory.

## 2026-10-16 — Step 09 sleep check deferred, Step 10 started

Owner: “We'll look at sleep later, you can move on.” The real System Sleep → Wake check for S09-C03/F033 is deferred to the end; Step 10 work proceeded out of order. Step 09 still needs that check before it can be sealed.

## 2026-10-16 — cleanup

Owner asked for the Codex-era bloat to be cleaned up. The Codex-only governance tooling and process documents were archived privately and replaced by [PROCESS](PROCESS.md) and `tools/receipt.ts`; the UI is being brought closer to the Superhuman references.

## 2026-10-17 — S14-C02 memory measured as physical footprint

Owner: “Accept physical footprint ≤500 MiB for S14-C02 and record it in SCOPE_CHANGE; keep reporting RSS.” Summed per-process RSS counts the Electron framework mapped into every process, so it overstates Glide's memory (≈1175 MiB summed RSS against ≈464 MiB physical footprint on 2026-10-17). The settled-memory limit is now the summed macOS physical footprint of all Glide processes (Activity Monitor's Memory) ≤500 MiB; `tests/perf-check.mjs` keeps reporting summed RSS and per-process values alongside it.

## 2026-10-17 — Windows and Linux before open source

Owner: “after the Mac version is fully done. Before I open source this I want a Windows and Linux version since it should be an app people use instead of default Mail app or Gmail.” Windows and Linux ports are planned for after all 15 Mac steps are accepted and before any open-source release. They are not part of current acceptance; do not add platform branches, dependencies or tests for them until that work is planned as its own step. Known macOS-only spots: credential-store `darwin` gates, osascript spelling, ⌘ bindings in `src/shared/commands.ts`, `hiddenInset` title bar and drag regions, macOS app-menu roles, Dock badge, POSIX file modes, `mac`-only packaging and the native `better-sqlite3` build.

## 2026-10-17 — renamed to Volplane

Owner chose **Volplane** (to glide without power) after “Glide” was found to clash with the Glide no-code company. A first-pass TMview search in classes 9/42 found no software conflict; Postwing was rejected because a live email delivery service already uses it. The public homepage and privacy policy will live on `volplane.me` (free first year through the Namecheap student offer; renewal from year two is a recurring cost), with FitLink on `fitlink.page` (Name.com student offer) and `edgetr.tech` as the umbrella site, hosted on Vercel. The owner chose free first-year domains over `volplane.app`. The old `glide-personal-gmail` Cloud project is not reachable from the signed-in account, so a new Volplane project is created under the signed-in development mailbox (owner override 2026-10-17; it sits in that account's Workspace organization, whose admins control it). Keychain encryption is keyed by app name, so Google and ChatGPT are reconnected after the rename; the mail cache is copied once from the old Glide folder, which is left in place. New mail carries `X-Volplane-*` correlation headers and legacy `X-Glide-*` headers are still read. The repository folder, remote, dated research and evidence root keep the Glide name.

On 2026-10-17 the public site went up: `site/` (static homepage + privacy policy) deploys to the Vercel project `volplane` on `volplane.me` (Vercel nameservers; verified in Google Search Console under the development mailbox via a Vercel DNS TXT record — keep that record). The Google project `volplane-mail` (Internal audience) lists `https://volplane.me` and `/privacy` with `volplane.me` as authorized domain; the Desktop client is "Volplane Desktop". edgetr.tech now serves a separate `edgetr` Vercel project (source `~/Edgetr-site`, outside this repo) and forwards other paths to fitlink.page, where FitLink now lives.

## 2026-10-17 — Edgetr design language

Owner wants Edgetr to be a design-first company with one shared design principle across Volplane, FitLink and edgetr.tech, while each product keeps its own look. The principle is "calm instruments": quiet surfaces, with the working product as the one memorable thing. The Volplane selected-row side bar is replaced by a rounded inset tint highlight with a ring, and keyboard focus adds a 2px ring. `founder@edgetr.tech` is the public contact on all three sites; Git authorship and work identity stay `g.egesuren@gmail.com`. [docs/design/DESIGN.md](../design/DESIGN.md) owns the rules, tokens and writing guidance.

## 2026-10-17 — bring your own key, closed source

Owner: “I'm thinking of removing Sign in with ChatGPT and making it a subscription or BYOK … So it would be close sourced, not open source like the initial plan.” Decision after discussion: **go BYOK (OpenAI and Anthropic keys), closed source, and replace Sign in with ChatGPT.** Reasons: OpenAI offers ChatGPT plan usage to open-source and local personal projects and puts paid apps on a partner waitlist, so a paid closed-source Volplane cannot rely on it; user-supplied keys keep every AI request going straight from the Mac to the provider, which keeps the no-server privacy story and the cheaper Google verification route; a paid app is a proven path for a Gmail client (Mimestream).

What changes: the open-source release in the 2026-10-14 and “Windows and Linux before open source” entries is withdrawn; Volplane stays private and ships as a closed-source product. Step 10's Sign in with ChatGPT acceptance is superseded by [Step 16](step_16.md) (F062); Steps 11, 12, 14 and 15 prove their inference rows with the owner's own API keys instead of a ChatGPT plan. Keys live in a Keychain-encrypted record in main, never in the renderer or logs. A paid subscription for the app through a merchant of record (Paddle or Lemon Squeezy) is planned but unscheduled (F064, deferred); a hosted “AI included” tier that would route mail through a Volplane server is deferred (F063). The site and privacy policy keep describing the ChatGPT plan until the app actually changes, except the open-source promise, which is removed now.

Cost: owner (2026-10-17): “what about we use my OpenRouter API key with OpenRouter's free router so I don't spend anything? I have like 1000 free messages per day, it should be enough to test our harness.” So OpenRouter is a third supported provider, and its free router (`openrouter/free` with zero maximum prices, the same pin FitLink uses) is the zero-cost path that proves the harness in Step 16. The owner enters that key in Settings when the build exists; it never goes in the repository, chat or evidence. Direct OpenAI and Anthropic checks need prepaid credit and stay open until the owner authorizes an amount; a missing credit is a blocker, never a reason to use another route.

## 2026-10-17 — Volplane Sync planned

Owner asked how settings and API keys could carry over between the desktop app, a future browser client, another computer and later mobile “not needing a reentering or re-setuping when switching between them”, without Volplane storing anything. A shared local file was ruled out: browsers can't read it (only Chrome and Edge, after a file picker), and it would keep keys in plain text outside Keychain. A localhost bridge to the desktop app was ruled out too, since any website could probe it and it only works while the desktop app runs. Decision: [Step 17](step_17.md) plans Sync through the user's own Google Drive app-data folder. Everything is encrypted under a passphrase only the user knows, each device writes its own file, and send-later stays with the device that owns it. It is planned for after Step 15, ahead of the Windows and Linux ports, and is not part of current acceptance. Its first criterion tests whether a Web client in the same Cloud project can see the Desktop client's folder, since browser and mobile reuse depends on that. A browser client and mobile remain deferred.

## 2026-10-17 — Sync on every platform, verified Google app, production project

Owner: “I don't want my users to have to wander in Google Cloud Console … Also I want this sync for Desktop(s), Browser, and future Mobile app.” After the S17-C01 result (the Drive app folder belongs to the Cloud project), the owner recorded four decisions:

- **Sync covers every Volplane client:** desktop on Mac, Windows and Linux, a browser client and the future mobile app. Step 17 builds the format and the desktop side; each later client implements the same format. The browser client and mobile remain deferred as apps.
- **Users never touch Google Cloud Console.** The fallback noted when the Windows/Linux plan was made, where each user brings their own OAuth client if verification fails, is withdrawn. It would push users into the Console and need a client per platform per user, which is unworkable on mobile.
- **Google verification is the path to public users.** Volplane's own OAuth app goes through Google's verification for the restricted Gmail scope. The Drive `drive.appdata` scope is non-sensitive and adds nothing to that review.
- **A production Cloud project comes before public users.** It is created outside the development mailbox's Workspace organization, under the work identity or an Edgetr organization. That project is the one verified, every client (Desktop, Web, iOS, Android) lives in it, and Sync ships from it, because synced data cannot move between projects. `volplane-mail` stays the development project for the owner's checks; no public user signs in through it.

## 2026-10-18 — Ask AI becomes a docked chat over the mailbox

Owner: “with the Ask AI V2, I want to be able to ask follow-up questions to the AI too.” And: “It should do it automatically, I don't want the user to choose a mail to add as context, the AI should look at mails from or to the same address as the current one, mails that have similar topics etc. and check their contents for additional context too, just like Claude and ChatGPT's memory system where it 'learns' from the user's chats and can read other threads not just the current one, but for mail instead of chat.”

Decision: Ask AI (⌘J) is a non-modal chat panel docked bottom-right. The user keeps reading and navigating while it is open, and a cited source opens in the main view without closing it. Answers form a conversation that lasts while the app runs: a follow-up sends the earlier questions and completed answers to the provider as real multi-turn input, the newest kept within a size cap. New chat and an account change clear it, and closing the panel cancels an answer still being written.

The scope picker is gone. For every question main chooses downloaded mail itself, with no Gmail call: the open conversation, the active search's results, recent mail from or to the open conversation's people (not the account's own addresses), full-text matches for the question's topic and the chat's earlier questions and sources, and the mail of a period the question names ("yesterday", "last week", "in September"), falling back to recent mail. Trash, Spam and attachments stay out and the total is bounded. Every message used is listed with why it was included: it can be cited, its change makes the answer stale, and each answer's coverage line counts it.

This is retrieval over the local cache for each question rather than a stored memory. Nothing is learned or kept beyond the chat itself, and mail leaves the Mac only to the active provider after that provider's consent.

## 2026-10-18 — Volplane AI remembers, and acts with confirmation

Owner: “I think it should be more aware of itself (Volplane AI), I should be able to see my old AI chats, Summary should have a chat at the end after the summary, Command + J AI should know about older summaries too.” And: “I want it to be more agentic, we should give it more tools in our harness to be the perfect email AI companion, it should ask for confirmations of course when it's doing something so it doesn't fuck up, but look at what other email AI's have, and what people might want their mail agent to do, and improve the harness.”

Decisions:

- **Volplane AI knows itself and the screen.** Its instructions name it as the assistant built into Volplane and describe what the user is looking at: the open conversation, a summary on screen, the active search or view. They also say what it can do and the app's own shortcuts, taken from the command registry.
- **Chats and summaries are kept.** Ask AI chats, their completed answers and thread summaries are stored in the local SQLite cache, partitioned by account. ⌘J has a chat history to reopen and continue a past chat, and a summary card ends with its own chat about that conversation, with the summary as its first answer. Ask AI context includes stored summaries, treated as untrusted model output like earlier answers. This replaces “the chat lasts while the app runs” from the entry above.
- **Volplane AI uses tools.** Read tools run without asking: search mail (the cache first, then Gmail's own search beyond the cached threads), read a conversation, list a view, find who still owes a reply, look up a person's history, and list drafts, scheduled sends, reminders and labels. Every tool that would change mail only proposes. Main validates the proposal and the app draws a card from its validated fields, never from the model's text; nothing happens until the user approves the card.
  - The tools that propose changes: drafting a reply, forward or new message; sending a prepared draft; archive, trash, read, star, label and move, singly or in bulk; reminders; scheduled send; and creating a label.
  - A bulk action freezes the conversations it will change when it is proposed. Its card names the verb and the count and lists them, and Undo goes through the operation journal.
  - Sending happens only when the user clicks Send on a card that shows the full draft: From, recipients, subject, body and attachments. That click is the send action; it is tied to the draft's revision and goes through the normal send path with its Undo delay. One send per card.
  - A recipient must come from the user's own words in the chat or from a message header in the account's mail, never from text inside a message body. The card flags recipients who are new to the conversation.
  - Mail text never triggers an action by itself; enforcement lives in main, not in the prompt. AI output renders no images, and the model gets no web fetch.
- **Excluded for now:** Calendar and invites, the Contacts and Drive APIs, Gmail filters, drafting or sorting on arrival or any unattended rule, permanent delete, unsubscribe, web browsing, memory the model writes itself, and batch send.
- **Links:** a mailto link anywhere in Volplane opens Volplane's composer instead of the system mail app.

The research behind the tool set compared Superhuman, Shortwave, Gemini in Gmail, Copilot in Outlook, Spark, Fyxer, Zero, Inbox Zero and Missive, and drew on OWASP's guidance on excessive agency.

## 2026-10-19 — Windows updates without code signing

Owner chose, for the Windows port: ship unsigned, with Volplane's own update signature. Each update manifest is signed with an Ed25519 key Volplane holds, the public key is built into the app, and the app refuses any update that doesn't verify. Without Authenticode, `electron-updater` only checks the SHA-512 in `latest.yml`, which comes from the same host as the update; our own signature closes that gap at no cost. New users still see SmartScreen's "Windows protected your PC" on the first install, and Windows 11 Smart App Control can block unsigned apps outright. A Microsoft Store (MSIX) channel and paid Authenticode signing (Azure Trusted Signing, OV certificates) stay open for later; signing needs the owner to name an amount.

## 2026-10-19 — the local copy works out of sight

Owner: “it should just be a feature of the app though, not necessarily another tab… so the app feels fast and snappy without making the user feel like ‘Wait, what does Volplane even download to my device’.” The local mail copy stays (about 15 MB on the owner's mailbox) and keeps lists, search and offline fast, but “downloaded” is no longer a user-facing word. The Downloaded view is removed. Search has no scope button: it asks Gmail while connected and the local copy while not, and offline results say “Offline”. Settings, errors, Ask AI's tool lines and cards no longer say downloaded or cached, and Volplane AI is told never to.

## 2026-10-19 — public sign-in before verification

Owner asked for Volplane's Google sign-in to work for anyone who downloads it from volplane.me/download, starting with 0.2.6, while full verification waits. This departs from the 2026-10-17 entry above, which put verification before any public user: verifying `gmail.modify` ends in a yearly paid security assessment (about USD 500–900 at AL1, see the [verification plan](../research/google-verification-2026-10-17.md)), and paying for it is the owner's call.

- **Project.** The production project is `volplane`, with no organization, under the work identity `g.egesuren@gmail.com` (the research's option A). The Edgetr organization (option B) needs the owner to create accounts, so it waits; a no-organization project can move into one later.
- **Audience.** External and In production. Anyone can sign in past Google's "Google hasn't verified this app" screen, up to 100 users over the project's lifetime, counting the owner and testers. Branding (volplane.me, its privacy policy, the owner's contact, no logo) passed Google's free brand verification; data access (`gmail.modify`) is not verified and was not submitted. `volplane.me` is verified in Search Console for the work identity through a second DNS TXT record. No billing account is attached.
- **Releases.** From 0.2.6 every release embeds that project's "Volplane Desktop" client, and `npm run release:mac` stops without it. `volplane-mail` stays the development project, in Testing, and no release uses it.
- **Existing installs.** A grant made with the imported development client can't refresh with the production client, so it opens as Session expired with Reconnect. The owner reconnects once after updating.

## 2026-10-19 — FileVault protects the mail cache; the client import is gone

Owner chose, before submitting `gmail.modify` for Google's review: meet the Workspace policy's encryption at rest for data on portable devices with FileVault, not with Volplane's own cache encryption. From 0.2.7 Volplane reads `fdesetup status`, and while FileVault is off it asks for it on the sign-in screen and in Settings → Account, with a button to FileVault in System Settings. (Apple silicon and T2 Macs always encrypt the internal disk; FileVault ties that encryption to the login password.) The privacy policy says the same, and that no one at Edgetr reads user mail. Encrypting the SQLite cache with a Keychain key stays open if Google or an assessment asks for it.

The Settings import of a Google client file is removed: release builds embed the production client, and a development build gets its client the same way, from `VOLPLANE_GOOGLE_CLIENT`. A build without one shows that it has no Google client and offers no sign-in. The owner chose to submit the free review once 0.2.6 is live, after approving the demo video, and to keep the 100-user cap until then.

## Old → current milestone mapping

| Old milestone | Current treatment |
| --- | --- |
| 01–06 | Retained personal baseline/read/search/actions/drafts/delivery/keyboard gates; mail safety stays mandatory. |
| 07 | Retained splits/snippets/signatures/Quick Quote/mail-derived contacts; Instant Intro and proprietary bulk-zero parity deferred. |
| 08–10 | Retained offline/recovery, local reminders/send-later and official ChatGPT connection. F033 now closes in local step 09; no hosted delivery obligation. |
| 11 | Narrowed to user-triggered summaries/writing/replies, explicit preferences and native spelling. Inline predictions/unattended inference deferred. |
| 12 | Narrowed to cited answers over explicitly selected personal mail. External Knowledge Base/files/crawling deferred. |
| 13 | Advanced automation/auto-drafts/classification/archive/briefings deferred. |
| 14–15 | Calendar/events/availability/meeting-link/Smart Send extras deferred. |
| 16 | Current step 13: personal settings, notifications, local print/PDF and verified From. Extra connected accounts/tabs, auto-Bcc, vacation responder, service grammar and mute/unsubscribe/block extras deferred. |
| 17–25 | Removed from active execution: voice, MCP, collaboration/team/CRM/hosted scheduling/booking/tracking/enterprise/Outlook/mobile. Collaboration can be requested later. |
| 26 | Current step 14: retained personal security/performance/migration/package checks, without tenant/Calendar/device obligations or invented performance data. |
| 27–28 | Combined as current step 15: all personal final-build replay, real two-hour soak, independent final review and private handoff. No full 61-row/platform parity. |

## Deferred feature IDs

Outside current acceptance; do not build UI, dependencies or tests for these until the owner asks.

- F011 — Mute
- F012 — Unsubscribe / block
- F017 — Additional accounts / native tabs
- F027 — Instant Intro
- F028 — Auto Bcc
- F030 — Inline Autocomplete
- F034 — Smart Send
- F035 — Out of Office
- F042 — Knowledge Base
- F043 — Auto Reminders
- F044 — Auto Drafts
- F045 — Auto Labels
- F046 — Auto Archive
- F047 — Voice writing
- F048 — Briefings / follow-up workflows
- F050 — Calendar day/week
- F051 — Event create/edit/delete / Instant Event
- F052 — Free-time insertion
- F053 — Booking pages / live availability
- F054 — Team free/busy
- F055 — CRM
- F056 — Grammarly
- F057 — Read statuses / Recent Opens
- F058 — Shared threads / comments / drafts
- F059 — Team snippets / knowledge / reply indicators
- F060 — MCP
- F061 — Admin / enterprise security
- F063 — Hosted "AI included" tier (would route mail through a Volplane server)
- F064 — Subscription purchase and licensing through a merchant of record
- F065 — Volplane Sync (planned as [Step 17](step_17.md); joins the manifest when scheduled)

F033 retains only local Send Later in step 09. F038 is on-demand summaries; F041 explicit personal writing preferences. Stable IDs preserve research traceability; the active manifest and detailed personal ledger own their narrowed acceptance. Native spelling remains F029, without paid Grammarly or predictive AI.

## Cost boundaries and primary sources

- [Gmail standard API quota/pricing](https://developers.google.com/workspace/gmail/api/reference/quota): quota-bounded standard use, no new paid overage/infrastructure setup.
- [Official ChatGPT local/open-source integration](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt): existing eligible plan consent and allowance; not free inference without an eligible plan or unlimited usage. Private local use is the current integration target; eventual distribution must refresh then-current requirements.
- Free/open-source library choices are verified for license/runtime compatibility at adoption. No paid SDK/editor plugin is needed for current acceptance.

Scope reduction does not change draft persistence, uncertain-send reconciliation, actual recipient proof, account/credential boundaries, isolated HTML, untrusted-email handling, cancellation, privacy or real packaged verification.

## 2026-10-19 — Multiple mail accounts and providers

The owner authorized implementation of Outlook, iCloud Mail and paid Proton Mail Bridge alongside Gmail, with several accounts per provider, fast switching, account labels and account/provider-specific AI consent in Quick Settings. Shared AI keys/model remain global. Outgoing AI actions require an explicitly named sender; missing or ambiguous selection asks rather than guessing. Cross-account source mail needs both accounts to consent. The owner merged it on 2026-10-20 as release 0.4.0. Live sign-in and delivery wait for the owner. This supersedes the earlier exclusion of Outlook and extra accounts (F017); native tabs and other deferred features remain unscheduled. The providers were removed again in 1.0.0 (2026-10-25 below).

## 2026-10-22 — Single-account AI sender selection

The owner requested that AI use the sole account without asking for the sender email. The owner also requested a local From dropdown for multiple accounts, with connected addresses and provider icons, plus sender, recipient, subject and body editing on AI cards. No typed sender address is required. Main pins the resolved identity and preserves per-account consent, approval cards and send authorization checks.

## 2026-10-22 — independent Noise and correction learning

The owner chose in-app learned examples instead of an editable NOISE.md file and requested Noise as a separate switch so it can run with Auto organize off, released as 0.5.6. Explicit Noise/Not Noise choices save bounded account-scoped source snapshots atomically with corrections. Future authorized Noise requests can use a small selection as untrusted examples; no automatic classification becomes feedback and no extra learning inference runs. Settings can review and forget examples without removing manual corrections. Correction and Forget actions offer Undo with revision/epoch guards. This supersedes Noise requiring topic sorting and authorizes this bounded feedback storage, not general model-written memory.

## 2026-10-23 — Agentic Volplane AI (0.6.0)

The owner asked for a more personal and agentic Volplane AI, released as 0.6.0:
- **Next steps:** proactive follow-ups under answers.
- **Writing memory:** per-account notes on how the user writes to each person, learned from the user's own sent mail.
- **Files:** finding and attaching files from folders the user allows.
- **Draft replies:** background drafting of replies to new mail that wants one, with allow and block lists and a row mark.
- **Coding agents:** handing tasks to the user's own locally installed Claude Code and Codex in chosen projects, with project import between them, and notice when a task finishes.

This supersedes the exclusion of model-written memory for writing-style notes, and of unattended automation for background drafting, which only prepares cards. It authorizes running the user's coding CLIs from approved cards. Nothing sends, saves a draft, attaches a file or starts a task without the user's click on its card. MCP, file contents and sending without a click remain out of scope.

## 2026-10-23 — Ask AI beside conversations, the account menu and the From default

The owner asked for:
- **Ask AI beside a conversation:** opening a conversation opens Ask AI next to it without taking focus, with prompts for that conversation and for the mail, and the conversation's reply bar docked in the panel while it is open. A setting turns the opening off.
- **From:** Ask AI's From starts on the mailbox on screen, which is the one Ask AI reads; the user can still choose another connected account. This supersedes "no active-account default" for the renderer's From dropdown. The model is still never told to pick a sender itself.
- **Account menu:** one click on the account name switches accounts, each with its AI switch. Turning AI on still shows the provider disclosure first.
- **Background activity:** sync and AI work running on their own show as a quiet turning icon, with what runs on hover.
- **Per-account API keys:** every account shares the keys by default, and an account may use its own (Settings → AI → Keys). This supersedes "AI keys and model remain global".

## 2026-10-24 — Windows is a supported platform

Owner started the Windows port and, after the first Windows run, decided: Ctrl stands in for ⌘ on Windows (built-in text keys such as Ctrl+V keep working); the Windows window looks native, with everything in the top bar; coding agents must work on Windows (the test laptop has Claude Code installed); Windows data should be encrypted harder (“so it doesn't randomly leak all the data”), with a one-time setup acceptable if it stays secure; a tray icon keeps Volplane working in the background with its window closed; macOS and Windows, the two platforms actively supported, both get an in-app updater (look at how T3 Code updates on Windows); and every macOS wording reads as Windows on Windows. From now on every change ships to both platforms. Volplane encrypts its own mail cache on Windows (Windows Home has no BitLocker), so Windows shows no disk-encryption notice; macOS keeps relying on FileVault.

## 2026-10-25 — Volplane 1.0.0

After an analysis of the reader, sync, layout and setup, the owner decided the next release is 1.0.0 ([plan](release-1.0.0.md)):
- **Gmail only.** Outlook, iCloud Mail and Proton Mail are removed (iCloud needs an app-specific password, which is too much setup). Several Gmail accounts stay, with a faster account dropdown (⌃1–9) and an All inboxes view. This supersedes the 2026-10-19 multi-provider decision.
- **Every email shows.** All known causes of blank, cut-off or broken mail are fixed on macOS and Windows.
- **Dark reader without a switch.** Mail follows the app's theme: plain mail in the app's colours, mail with its own dark styles shown dark, designed mail colour-adapted. There is no per-message "Show original" switch; the owner wants fewer toggles.
- **Remote images load automatically.** Main fetches them without cookies or referrer and blocks tracking pixels and known trackers; the message frame still makes no network request. This supersedes "block remote images by default". The sender can still see the IP address and the time of opening.
- **Layout.** List and reader side by side in wide windows; a left navigation that opens on click, never on hover; a sender popover instead of the contact panel; brand logos, a waiting-on-you line and one-click unsubscribe.
- **Sync.** List details for the Inbox and the last 12 months in the background, bodies on open, no Load More.
- **Setup.** A one-time onboarding for every user after the update that teaches the basics. Its first AI run is free. Settings shrink to one Sort my inbox switch plus an Advanced section. Bulk actions are no longer limited to 100 conversations.
- **Volplane account and Volplane AI.** This supersedes "no hosted backend" (F063 and F064 are now scheduled):
  - **Account:** a Volplane account (Clerk), separate from mail accounts and usable on several computers. Usage is tracked per Volplane account.
  - **Backend:** Convex. It stores only the account's ID, tier (Free, Trial or Pro), trial end, onboarding state, usage counters and a payment reference. No mail, Google data or other personal data.
  - **AI:** Claude Haiku 5.5 on the owner's Anthropic key, held by the backend and never shipped in the app.
  - **Tiers:**
    - Free: a monthly budget. It covers really light use; a heavy user spends it in about three days.
    - Trial: 14 days of Pro, once per account, with no payment details; it returns to Free afterwards.
    - Pro: $5 a month, with a weekly budget (a $7 four-week cap) and no 5-hour limit.
  - **Limits** live in Convex so they can be tuned. The owner can set a tier by hand for testers.
  - **Pro and Trial:** sorting and Noise are on by default and reach every new unsorted message. AI search is Pro and Trial only.
  - **Paywall:** no core feature is locked behind it.
  - **BYOK** stays.
- **Google.** No CASA. Volplane stays unverified with up to 100 users. At 1.0.0 the pending verification answers and the privacy policy are updated to describe the backend.
- **Spending.** Anthropic API credit for Volplane AI is authorized. Hosting stays on free tiers.
- **Platforms.** The Mac version is finished first, then verified on Windows when the test laptop is reachable. 1.0.0 is released when both pass.

## 2026-10-30 — 1.0.0 ships to macOS first; Volplane AI deferred; review triage

The owner resumed 1.0.0 and changed its plan:
- **Releases may stagger.** 1.0.0 ships to macOS once Steps 3–5 pass on the Mac. Its Windows release follows once it passes on the Windows laptop. Until then, Windows downloads and updates stay on the last Windows version that passed (0.7.1). This supersedes "a release always carries both". Changes are still made for both platforms in the same change.
- **Step 6 (Volplane account and Volplane AI) is deferred** as unnecessary complication for now. The 2026-10-25 decisions about it (Clerk, Convex, Haiku 5.5 on the owner's key, Free/Trial/Pro, $5 Pro, what the backend may store) stand for when it is scheduled. 1.0.0 keeps bring-your-own-key AI.
- **Windows verification blocks only the Windows release**, not the Mac release.
- **Review triage.** Every step is still reviewed by GPT-6.1-Sol, but not every finding must be fixed. Each one is weighed by how likely it is to happen and how bad it would be. Contrived edge cases below that bar are dismissed with a reason instead of looping on them. This was recorded in AGENTS.md (Reviews) and CLAUDE.md.

## 2026-10-30 — 1.0.0 from the owner's live test

After trying 1.0.0 on the real mailbox, the owner asked for these before the macOS release:
- **No opening on hover beside the reader.** It suited the one-pane layout, where hover still selects; side by side, only a click or a key moves the cursor, and the hovered row shows its own actions.
- **Done.** The Inbox should work like an inbox: E is called Done, with a labelled Done button in the open conversation. Asked whether Done should archive or only dismiss from Waiting on you, the owner chose archive: it leaves the Inbox and Waiting on you, with Undo.
- **The reader beside the list** loses its sheet, which looked like a card in a card.
- **Manage accounts** moves into Settings → Account rather than a dialog over Settings: features that need several clicks when they could be on one screen are disliked.
- **Organize now** says which model it will use, not the last run's.
- **Texture.** The app looked too flat and single-coloured: a fine paper grain on the app's own surfaces, and a blurred, grainy backdrop under dialogs (DESIGN.md, Paper texture).
- **The view tabs** stay at the middle of the window whether the navigation is open or not.
- **A reply in the conversation** keeps Send in view, and a recipient whose name holds another address shows the address the reply really goes to.
- **The welcome** was easy to miss: its coach marks become accent cards with an arrow, the target spotlit in a dimmed window.

## 2026-10-30 (later) — simple first, Done view, step-by-step Undo, removing accounts

From the owner's second live test:
- **Simple first.** Volplane should feel like a mail app for someone with ADHD: only what needs attention shows; the rest waits one level down (DESIGN.md, Principle). Reads never toast.
- **Grain** only on the blurred backdrop under dialogs; on every surface it was tiring.
- **Done view** in the navigation, for mail marked done.
- **Undo goes back step by step** (E E E, then Z Z Z undoes all three, newest first); an undo is never undone. Toasts leave sooner.
- **Disconnect means remove:** the account, its credentials and its cached mail leave Volplane (its mail stays in Gmail). Accounts show their Google photo, or a photo the user chooses.
- **Reasoning** moves to Settings → AI, per provider and model, with each model's own levels.
- **Ask AI** becomes a full-height docked panel with sharing consent in place; the reply box docks at the bottom of the reader and stays put while the conversation scrolls.
- **Reply drafts:** a reply stays with its own conversation, and one emptied back to how it started is discarded.

## 2026-10-31 — owner accepts macOS 1.0.0 for release

The owner tested the current development build, accepted it as good enough for 1.0.0, and asked to commit all uncommitted work to PR #52 and publish the macOS release from that source. Remaining small tweaks can follow in later patch or minor releases. This authorizes merging the release source and publishing macOS 1.0.0; Windows stays on its last verified release until checked on the Windows laptop. The latest live-test changes carry owner acceptance, not a new independent-review verdict.

## 2026-10-31 — 1.0.1: a key is the opt-in, no output caps, account menu

Owner, after Writing style failed on Claude Haiku 5.5 with "The provider did not finish the answer.": "Why do we have output token limits for a BYOK service, don't do it." Every Anthropic request had asked for at most 4,096 output tokens (32,000 at xhigh and max), and thinking counts toward that. A request now asks for the model's own maximum (the Models API's `max_tokens`, else its family's), and the style run lost its own 30,000-character cap.

Owner: "if the user entered an API key to use AI, we should let them use AI without worrying about toggles to enable AI, clicking allow etc." and "for the things it does it needs a permission card, I was talking about normal Ask AI stuff". The per-account and per-provider mail-sharing consent, its disclosures (Settings → AI's switch, Settings → Account's AI switch, the Allow and Not now prompts, the setup card's last step) and every check of it in main are gone: an entered key is AI for every account using it. Cards for actions that send or change mail stay, and approved sends and timers stay bound to the keys, provider, model and effort they were approved on. The owner also asked for attachments to go to the AI when they matter to the request, and for fewer arbitrary limits.

The account menu, which the navigation clipped to its own width, is drawn over the window.

1.0.1 is one PR holding the macOS and Windows work: the Mac thread does macOS and the shared changes, the Windows thread on the Windows test laptop does Windows, and the Mac thread merges every PR with the owner's account as a merge commit (Vercel won't deploy commits authored outside it).

Found while testing 1.0.1 on macOS 27.2: closing Volplane's last window ended the app about two seconds later, because the hidden keep-alive window 1.0.0 relied on no longer counts. 1.0.1 shows a window that draws nothing instead (see AGENTS.md, Running with windows closed), so sync, notifications, timers and sends carry on with the window closed again.

## 2026-11-11 — UI audit pass

After a UI audit of 1.1.5 the owner approved every item it listed ("do all of them"). What changes a rule that stood before:
- **The first screen** is a first-run screen of its own (the icon, one sentence, the Google button), not the empty mail shell, and it has one way to sign in. An expired account keeps its mail with Reconnect alone.
- **The Inbox's splits sit over the list** beside the reader, no longer at the window's middle (2026-10-31), so Ask AI opening never moves them. With the list on its own they stay centred.
- **Senders without a logo** show an initial in one-line rows, where 2026-10-31 left an empty slot. Beside the reader there is still no slot.
- **Summarize** is one button among the conversation's actions; the bar over every conversation is gone, and the card shows once a summary exists.
- **The keycap** is drawn in the shortcut sheet and on a toast's key, not only in the welcome. **Inbox zero** gets the app's one drawing.
- **The command palette** has a light dim with no blur or grain, lists recent commands and the conversation's actions first, and searches mail for what was typed.
- **Settings** gains a Mail pane (Signatures, Snippets, Splits, out of Advanced); an account's Edit label and Remove move into a More menu.
- **List rows:** a long subject takes the line, rows under a date section show the time or weekday, search marks its words, counts are shortened past 999, and the app's text no longer joins facts with a middle dot.
- **The reader's Back, previous and next** are ordinary buttons in its top row, not floating pills.

Asked in the same audit, then left to the agent ("you can make the decisions"): the palette's third group is headed Commands, Spam is a shield, and the composer names the account only for its own address. The navigation, search and the filters stay unavailable while any composer is open, a docked reply included (`hasAccount` in the command context). Opening them up for a docked reply was built and taken out again before release: its review found that the path a docked reply takes when its conversation leaves the screen (`Composer.tsx`, the cleanup that closes it) reports a failed save but still lets the reply go, and can mount the same reply again while its earlier discard is still on its way. Both already apply when another row, a tab or Inbox is chosen with a reply docked, and need a durable Close before the conversation leaves; that is a change of its own.

The owner then asked for the pass to be released: 1.2.0 for macOS, Windows following once its build is checked on Windows.

## 2026-11-16 — Security pass: mail that costs more than its size

The owner asked for a security check and for the fixes to go straight to `main`. Four reviewers read the areas again after the 2026-11-12 review; nothing they found runs code, reaches the bridge or leaks a token. What was fixed is mostly one hostile email freezing or ending the app, and a few ways of misleading the reader. Decisions made under that request:

- **Mail whose HTML would keep Chromium's parser busy shows its text part.** The count behind it (`src/shared/html-cost.ts`) covers the costs measured in three review rounds, not every one Chromium has. The lasting bound is to prepare mail (parse, sanitize) in a window that can be stopped after a time limit, which is the larger change the 2026-11-12 review also proposed (its item 6). Not built: it reorders the reader's pipeline.
- **An SVG is shown only in a plain profile** (`src/main/mail/svg.ts`): no filters, patterns, markers, dashes, blending, embedded images or animation, and a budget on what it draws. A sender's BIMI logo or a picture that uses those shows as no logo or no picture.
- **A link's tooltip is where it goes**, never the sender's `title`.
- **An AI card's body** has nothing unseen in it and no padding that pushes text out of sight; the card's scroll box itself is unchanged.
- **A release refuses more switches** (a program named to start its child processes) and ignores `NODE_TLS_REJECT_UNAUTHORIZED`.

Left for the owner, each needing a decision: the keychain helper still answers every earlier signed release (a helper rebuild and one Keychain prompt per Mac); `main` has no branch protection and two other parties can push to it; a SOCKS or HTTPS system proxy is bypassed for images (documented behaviour); one hostile mail can steer AI sorting of others into Noise; the AI card shows a long body in a scroll box.

## 2026-11-17 — Mail prepared in a window that can be stopped; a keychain helper that answers only a current release

The owner asked for both changes the 2026-11-16 pass left open ("I want this to be an enterprise grade app"), accepting that every Mac asks for Keychain access once more.

- **Mail preparation has a time limit.** A hidden window with no bridge prepares each body that isn't short first (2.5 s, and 1 ms more per 1,000 characters); one it doesn't finish shows its text part. Draft, snippet and signature HTML reaches a window only once it has passed there, and one that doesn't is handed over as text. A large paste goes in as text and takes its formatting once it has passed. Cost: a large mail's first open takes one more preparation (about 10 to 35 ms here), and the window holds about 130 MB while it is alive.
- **The keychain helper is new** (`com.edgetr.volplane.keychain2`, item "Volplane Credentials Key"). It answers only a release of 1.2.1 or later (a sealed marker `release.mjs` adds), started with no option, that alone holds the other end of the helper's own channel; every other program Volplane starts runs in a session of its own, and main's PATH is the system's. The first start of the next release asks once to move the password, then deletes every earlier item: going back to 1.2.0 or earlier means Reconnect, and again when coming forward.
- **`release:mac` refuses a version below 1.2.1.** The owner picks the number.
- **A release** ignores `VOLPLANE_UPDATE_FEED` and refuses to start with `NODE_DEBUG`.

Not checked: Windows (the probe window is shared code; the helper is macOS only); the real Keychain dialog and move, a login-item start and an update relaunch with the new helper, which need the owner's Mac and a signed release.

## 2026-11-21/22 — First-time-user pass, terms of service and pricing

Five simulated first-time users went from volplane.me to the app's first screen (released as 1.2.3). Afterwards the owner decided:

- **Pricing:** Volplane is free, and Volplane with your own AI key (BYOK) will always be free. A subscription with an optional Volplane account may come later for extra features; it stays optional. `site/terms.html` and the homepage's "Is Volplane free?" say this, and nothing else may promise more or less.
- **Terms of service** at volplane.me/terms, linked from every site footer and the app's first screen beside the privacy policy. Turkish law and Istanbul courts, keeping consumers' own rights.
- **AI switches:** without a working key, Sort my inbox and Draft replies show off and can't be switched; removing the last key turns both off, so a key added later starts neither.
- **Remove** says the account's mail and sign-in leave this computer and nothing in Gmail changes.
- **Supersedes** the 2026-10-25 tiers where they differ: nothing that works with the user's own key (AI search included) goes behind a tier, and the Volplane account is optional. The hosted Volplane AI itself, and what a subscription would add or cost, stay open.

## 2026-12-03 — Open source under GPL-3.0, with Sign in with ChatGPT beside keys

Owner: "open source it and add a Sign in with ChatGPT option alongside BYOK … We won't charge for it yet, and even if we'd charge, people charge for open source projects." This reverses the closed-source part of 2026-10-17. The licence is **GPL-3.0-only**; the owner keeps the copyright, so official builds can still be sold later. AI gets a fourth choice, the user's ChatGPT plan through Sign in with ChatGPT, which OpenAI offers to open-source projects; the three keys stay.

How it was published, after an independent review of the whole history found no secrets or private mail but did find Mobbin screenshots of Superhuman and a friend's machine details: the public repository `edgetr/volplane` starts from one fresh commit of the cleaned tree, authored as `founder@edgetr.tech`, and holds all work from now on. `edgetr/Glide` stays private as the archive, with its history and PRs. The screenshots are gone (the reference files keep the Mobbin links), and machine details, the friend's laptop and the development mailbox's address moved to untracked local notes.

The owner's Google clients stay out of the source, and a self-built copy uses its builder's own Google project and quota. Only official builds update themselves, so no self-built copy turns into an official build carrying the owner's client ([google](../agents/google.md)).

## 2026-12-10 — Paid Apple Developer Program: Developer ID signing, notarization, and removing the keychain helper

The owner enrolled in the paid Apple Developer Program. Official macOS releases move from the self-signed `"Volplane"` certificate to a **Developer ID Application** certificate with inside-out signing (`scripts/harden-mac.mjs`), Hardened Runtime, secure timestamps, Library Validation enabled (`build/entitlements/volplane.plist`: `com.apple.security.cs.allow-jit` only), and Apple notarization + stapling (`xcrun notarytool` + `stapler`) for both `Volplane.app` and `Volplane.dmg`.

- **Keychain helper removed:** `native/keychain/` and `build/keychain/volplane-keychain` (added 2026-11-17 because self-signed builds lacked a Team ID) are removed. Official macOS releases now use Electron's `safeStorage` directly (`"Volplane Safe Storage"`), where Apple's Team ID preserves Keychain access across updates automatically without prompts. Releases refuse `--use-mock-keychain` at startup (`startup.ts`).
- **One-time upgrade from `<= 1.3.1` on macOS:** Squirrel.Mac verifies updates against the running app's designated requirement, so existing Mac installs signed with the old self-signed certificate cannot auto-update across the certificate change and must download the first Developer ID–signed `Volplane.dmg` once. Cached mail stays intact; Google accounts recover via **Reconnect**, and `migratePreDeveloperIdVaults` sets aside undecryptable `v10` `ai-keys.encrypted` / `chatgpt.encrypted` files once as `*.pre-developer-id` so Settings → AI is never locked out.
- **Windows unchanged:** Windows installers remain unsigned for now (SmartScreen warns on first install; in-app updates still verify Volplane's Ed25519 signature).


## 2026-12-20 — Personal Google setup

The owner asked for an optional, guided way to use a personal Google Desktop client in the regular download, without compiling Volplane. This supersedes the earlier decision to remove client import. Keep the built-in sign-in, source builds and the existing update boundaries. Each mailbox can use its own client.

## 2026-12-28 — Delivery tracking from mail

The owner chose to include deliveries in Sort my inbox, with no page and no switch of their own. The Inbox and All inboxes show up to three parcels due today, above the mail. Parcel mail stays in place. A shop's confirmation can contradict a carrier's estimate, so compare the evidence and ask “Did this arrive?” whenever it may have come. A second opinion can change the wording but can never hide a parcel. Already got it has Undo. The model interprets mail across languages and senders. Volplane limits updates to local parcel records and opens the original messages. This adds no hosted tracking, carrier requests, notifications or authority to change mail.
