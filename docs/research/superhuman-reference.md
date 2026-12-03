# Superhuman Mail reference for Glide

Researched **2026-10-13** against first-party Superhuman documentation. This is a planning reference, not a claim that Glide implements these features. Product behavior and plan availability can change. Glide currently targets one personal Gmail account, `g.egesuren@gmail.com`, on macOS, using Electron, React, TypeScript, SQLite, and macOS Keychain protection for credentials. Rust is deferred.

## Product boundaries

Superhuman Mail is the email product discussed here. Its help center also contains Superhuman Docs, Go, and Grammarly documentation; those products' shortcuts must not be mistaken for Mail shortcuts. [Mail documentation index](https://help.superhuman.com/hc/en-us/categories/46129576206733-Mail).

Mail adds an organizational layer to the underlying mailbox. Gmail messages, drafts, labels, stars, read state, and trash synchronize; splits, snippets, reminders, and read tracking are additional Mail concepts. Its Important split is distinct from Gmail's Important marker. [Gmail interoperability](https://help.superhuman.com/hc/en-us/articles/47464280644621-Executive-Assistants-Working-in-Gmail-via-Delegation).

## Keyboard and command design

The command palette exposes actions and their bindings; hover hints also teach shortcuts. Users can open the shortcut reference through the palette. Mail currently does not offer customizable shortcuts. [Shortcut discovery](https://help.superhuman.com/hc/en-us/articles/46005701270541-Keyboard-Shortcuts-in-Superhuman-Mail).

Below is a selected Mac reference, not an exhaustive transcription. `+` means simultaneous keys; `then` means a sequence. Letter shortcuts depend on the active view. The official v8 Mac PDF was visually inspected because its extracted text separates labels from keycaps. [Official shortcut PDF](https://download.superhuman.com/Superhuman%20Keyboard%20Shortcuts.pdf).

### Navigation and selection

These bindings are verified in the [v8 Mac PDF](https://download.superhuman.com/Superhuman%20Keyboard%20Shortcuts.pdf).

| Intent | Binding |
|---|---|
| Lower / higher conversation | `J` / `K` |
| Later / earlier message within thread | `N` / `P` |
| Open focused thread | `Enter` |
| Leave current view | `Esc` |
| Next / previous split | `Tab` / `Shift+Tab` |
| Toggle selection | `X` |
| Extend selection | `Shift+J` / `Shift+K` |
| Inbox | `G then I` |
| Sent | `G then T` |
| Starred | `G then S` |
| All mail | `G then A` |

### Mail actions and search

| Intent | Binding | Source |
|---|---|---|
| Find an action | `Cmd+K` | [Shortcut guide](https://help.superhuman.com/hc/en-us/articles/46005701270541-Keyboard-Shortcuts-in-Superhuman-Mail) |
| Start a new message | `C` | [Shortcut guide](https://help.superhuman.com/hc/en-us/articles/46005701270541-Keyboard-Shortcuts-in-Superhuman-Mail) |
| Search mailbox | `/` | [Search lesson](https://help.superhuman.com/hc/en-us/articles/46005814266253-Search-in-Seconds) |
| Archive | `E` | [Inbox Zero](https://help.superhuman.com/hc/en-us/articles/46005833597709-Achieve-Inbox-Zero) |
| Move to destination | `V` | [Clear inbox](https://help.superhuman.com/hc/en-us/articles/46005796611341-Clear-Your-Inbox) |
| Label picker | `L` | [Labels](https://help.superhuman.com/hc/en-us/articles/46005736546061-Labels) |
| Snooze / reminder | `H` | [Reminders](https://help.superhuman.com/hc/en-us/articles/46005666142733-Remind-Me) |
| Pending reminders | `G then H` | [Reminders](https://help.superhuman.com/hc/en-us/articles/46005666142733-Remind-Me) |
| Reverse last action / delayed send | `Z` | [Undo](https://help.superhuman.com/hc/en-us/articles/46005666743309-Undo) |
| Toggle star / read state | `S` / `U` | [v8 PDF](https://download.superhuman.com/Superhuman%20Keyboard%20Shortcuts.pdf) |
| Trash / spam | `#` / `!` | [v8 PDF](https://download.superhuman.com/Superhuman%20Keyboard%20Shortcuts.pdf) |
| Silence thread | `Shift+M` | [v8 PDF](https://download.superhuman.com/Superhuman%20Keyboard%20Shortcuts.pdf) |

Search supports operators and boolean combinations across inbox, labels, and folders. Useful documented examples include sender/domain and attachment filters. Glide should distinguish server search results from a potentially incomplete local cache. [Search lesson](https://help.superhuman.com/hc/en-us/articles/46005814266253-Search-in-Seconds).

### Composer and attachments

| Intent | Binding | Source |
|---|---|---|
| Reply / reply everyone / forward | `R` / `Enter` / `F` | [Attachments](https://help.superhuman.com/hc/en-us/articles/46005568142989-Attachments) |
| Submit draft | `Cmd+Enter` | [v8 PDF](https://download.superhuman.com/Superhuman%20Keyboard%20Shortcuts.pdf) |
| Submit and archive | `Cmd+Shift+Enter` | [v8 PDF](https://download.superhuman.com/Superhuman%20Keyboard%20Shortcuts.pdf) |
| Schedule delivery | `Cmd+Shift+L` | [Executive workflows](https://help.superhuman.com/hc/en-us/articles/47718700548621-Executives) |
| Reminder while composing | `Cmd+Shift+H` | [Reminders](https://help.superhuman.com/hc/en-us/articles/46005666142733-Remind-Me) |
| Discard current draft | `Cmd+Shift+,` | [Auto Drafts](https://help.superhuman.com/hc/en-us/articles/46005658551053-Auto-Reminders-Auto-Drafts) |
| Insert saved text inline / picker | `;` / `Cmd+;` | [Snippets](https://help.superhuman.com/hc/en-us/articles/46005686571149-Snippets) |
| Open attachment / link | `Cmd+O` | [Attachments](https://help.superhuman.com/hc/en-us/articles/46005568142989-Attachments) |

**Documentation conflict:** v8 gives `Cmd+Shift+A` for attachments and `0 then 0` for week; newer guides give `Cmd+Shift+U` and `2`. Verify the live app before adopting either. [PDF](https://download.superhuman.com/Superhuman%20Keyboard%20Shortcuts.pdf), [Attachments](https://help.superhuman.com/hc/en-us/articles/46005568142989-Attachments), [Calendar](https://help.superhuman.com/hc/en-us/articles/46005615985293-Calendar-Overview). The current availability guide assigns `Cmd+Shift+A` to sharing booking pages/free times, which suggests that shortcut changed purpose. [Share Availability](https://help.superhuman.com/hc/en-us/articles/46005575115021-Share-Availability).

### AI bindings

| Intent | Binding | Source |
|---|---|---|
| Ask questions of email | `?` | [Ask AI](https://help.superhuman.com/hc/en-us/articles/46005676610829-Ask-AI) |
| Generate or edit draft / selection | `Cmd+J` | [Write with AI](https://help.superhuman.com/hc/en-us/articles/46005557122957-Write-with-AI) |
| Detailed thread summary | `I` | [Auto Summarize](https://help.superhuman.com/hc/en-us/articles/46005642123917-Auto-Summarize) |
| Cycle suggested responses | `Tab` | [Instant Reply](https://help.superhuman.com/hc/en-us/articles/46005583725709-Instant-Reply) |
| Insert suggested response | `R`, `Enter`, or `F`, depending on reply mode | [Instant Reply](https://help.superhuman.com/hc/en-us/articles/46005583725709-Instant-Reply) |
| Draft event from email | `B` | [Create Event](https://help.superhuman.com/hc/en-us/articles/46005621734669-Create-Event) |

No dedicated keyboard binding was verified for Auto Labels, Auto Archive, Auto Drafts settings, or voice composition; use named commands/settings until verified. Older international-keyboard guidance describes `?` as shortcuts; the current Ask AI guide and v8 PDF assign it to AI. Treat historical cheat sheets as dated. [International keyboards](https://help.superhuman.com/hc/en-us/articles/46005584339597-Shortcuts-for-International-Keyboards), [Ask AI](https://help.superhuman.com/hc/en-us/articles/46005676610829-Ask-AI).

**Glide proposal:** one central action registry should supply palette entries, menus, shortcuts, accessibility labels, and enabled state. Single-letter shortcuts must not fire inside text inputs, rich text composition, IME composition, or dialogs. Preserve native text undo and link insertion; commands can be context-sensitive. Offer remapping and verify Turkish as well as US keyboard layouts. These are Glide design decisions, not claims about Superhuman internals.

## Inbox organization and time management

| Superhuman reference | Documented behavior | Personal Glide implication |
|---|---|---|
| Split Inbox | Configurable focused views based on search definitions and Auto Labels; views can be reordered and hidden when empty. Matching conversations can also remain in Important/Other when configured. [Custom splits](https://help.superhuman.com/hc/en-us/articles/46005636204941-Custom-Split-Inbox). | Saved inbox queries, not competing copies of messages. Start with deterministic rules. |
| Reminders / snooze | Temporarily removes thread from inbox; can return only without a reply or regardless of replies. Incoming replies cancel the conditional reminder. Pending and returned reminder views have distinct meanings. [Reminders](https://help.superhuman.com/hc/en-us/articles/46005666142733-Remind-Me). | Persist trigger policy, target thread, timezone, and cancellation state. |
| Scheduled messages | User can choose delivery time; Smart Send recommends times for Business/Enterprise on desktop and can cancel conditional delivery after a reply. [Scheduling overview](https://help.superhuman.com/hc/en-us/articles/47206763851533-Switching-from-Notion-Mail-to-Superhuman-Mail), [Smart Send](https://help.superhuman.com/hc/en-us/articles/46005572688525-Smart-Send). | Manual scheduling first; no recipient activity prediction needed. |
| Undo | `Z` reverses recent actions or unsends within ten seconds; extension of the window is not documented as supported. [Undo](https://help.superhuman.com/hc/en-us/articles/46005666743309-Undo). | Define a cancellable outbox delay before real transmission; avoid implying recall after delivery. |
| Snippets | Reusable private/team content, variables, unresolved-placeholder warnings, and saved attachments. [Snippets](https://help.superhuman.com/hc/en-us/articles/46005686571149-Snippets). | Private templates with placeholder validation; team distribution deferred. |
| Attachments | File picker and drag/drop, reply inclusion command, automatic forwarding inclusion, previews dependent on type/platform. [Attachments](https://help.superhuman.com/hc/en-us/articles/46005568142989-Attachments). | MIME correctness, inline images, safe filenames, explicit downloads, and useful preview limits. |

Inbox Zero workflow moves immediately to the next conversation after triage; a bulk archive tool and completion/streak feedback encourage clearing backlog. [Inbox Zero](https://help.superhuman.com/hc/en-us/articles/46005833597709-Achieve-Inbox-Zero). **Glide proposal:** retain predictable next selection and undo; make bulk archive an explicit reviewed action.

## AI feature inventory

| Feature | Verified Superhuman behavior | Glide proposal |
|---|---|---|
| Write with AI | Generate from instructions; rewrite selected text, change length, simplify, correct language, translate, and personalize tone. [Writing](https://help.superhuman.com/hc/en-us/articles/46005557122957-Write-with-AI). | On-demand selected-thread drafting/editing first. |
| Auto Summarize | Short summary near subject, expandable details, manual summary request; automatic coverage has exclusions and long-message limits. [Summaries](https://help.superhuman.com/hc/en-us/articles/46005642123917-Auto-Summarize). | On-demand summaries keyed by thread revision; budgeted automatic summaries later. |
| Instant Reply | Three suggested replies can be previewed before insertion and editing. [Replies](https://help.superhuman.com/hc/en-us/articles/46005583725709-Instant-Reply). | Optional response alternatives with user review. |
| Ask AI | Business/Enterprise assistant searches up to five years excluding trash/spam, combines email/calendar/web, drafts, handles attachments, and offers calendar questions. [Ask AI](https://help.superhuman.com/hc/en-us/articles/46005676610829-Ask-AI). | Read-only retrieval with message citations; clearly disclose coverage. Add mutations only as previewable user-approved actions. |
| Auto Reminders | Detects outgoing messages needing follow-up or applies to external recipients, with configurable timing and weekdays. [Automation](https://help.superhuman.com/hc/en-us/articles/46005658551053-Auto-Reminders-Auto-Drafts). | Optional follow-up suggestions before automatic scheduling. |
| Auto Drafts | Business/Enterprise creates response/follow-up drafts, variants and placeholders; edited drafts stop refreshing. Responses replace Instant Reply when enabled. [Automation](https://help.superhuman.com/hc/en-us/articles/46005658551053-Auto-Reminders-Auto-Drafts). | Explicit opt-in, strict budgets; never overwrite user edits or auto-send. |
| Auto Labels | Built-in categories plus deterministic custom criteria; Business adds prompt-based definitions with preview/corrections and ten AI custom labels. Recent fourteen-day messages and new mail are processed. [Labels](https://help.superhuman.com/hc/en-us/articles/46005657758861-Auto-Labels). | Deterministic local labels first; AI suggestions with confidence and manual correction later. |
| Auto Archive | Selected classifications or sender/domain rules skip inbox; protected senders and never-archive exceptions reduce false positives. Changes reflect in the underlying mailbox rather than creating Gmail filters. [Archive rules](https://help.superhuman.com/hc/en-us/articles/46005662460813-Auto-Archive). | Deferred; visible history, explicit rules, exceptions and undo required. |
| Knowledge Base | Business/Enterprise private or shared files/links ground AI; additions are desktop-only. [Knowledge Base](https://help.superhuman.com/hc/en-us/articles/46005666866829-Knowledge-Base). | Small user-selected personal facts/style profile before general file ingestion. |
| Write with Voice | Mobile iOS/Android English-optimized speech becomes a polished draft rather than literal dictation, can populate recipients/subject, and is available on all plans. Accepting remains separate from sending. [Writing](https://help.superhuman.com/hc/en-us/articles/46005557122957-Write-with-AI). | Defer until Mac text composition is dependable; no verified desktop equivalent asserted. |

Mail's AI documentation describes third-party storage with Ask AI and feature-specific retention, including ninety-day query/response retention for Instant Reply and summaries, and says neither Mail nor its vendors train on this data. These are Superhuman's claims, **not inherited promises for Glide or ChatGPT**. Glide needs its own accurate provider/retention disclosures. [AI data handling](https://help.superhuman.com/hc/en-us/articles/46005588676237-Superhuman-AI-Overview).

## Calendar and additional capabilities

- Appearance: light, dark, and automatic macOS theme matching are configurable through the palette. [Theme](https://help.superhuman.com/hc/en-us/articles/46005763646093-Theme). **Glide:** native system preference plus user override, readable dense rows and visible focus.
- Signatures: Gmail signature is reused, reply/forward insertion is configurable, and multiple signatures are currently handled through a snippet workaround. [Signatures](https://help.superhuman.com/hc/en-us/articles/46005771841933-Signatures). **Glide:** preserve the user's signature and avoid adding promotional footers.
- Contact context: sidebar profiles combine names, recent correspondence and third-party public social/work information. [Contact Pane](https://help.superhuman.com/hc/en-us/articles/46005778939789-Contact-Pane). **Glide:** first derive context from existing mail; external enrichment deferred.
- Quick Quote: selected source text is inserted as a quotation when replying/forwarding on desktop. [Quick Quote](https://help.superhuman.com/hc/en-us/articles/46005692763661-Quick-Quote). **Glide:** useful later composer improvement.
- Instant Intro: `Cmd+Shift+I` thanks an introducer and moves them to Bcc, with a customizable introduction sentence. [Instant Intro](https://help.superhuman.com/hc/en-us/articles/46005674036877-Instant-Intro). **Glide:** optional explicit recipient-editing action after core reply correctness.
- Calendar: desktop day/week views, Google/Microsoft calendar connections, secondary timezone, and notifications. Current guide gives `0` for day and `2` for week. [Calendar](https://help.superhuman.com/hc/en-us/articles/46005615985293-Calendar-Overview).
- Scheduling: suggested events from email, availability-based planning, editing recurring events, and meeting links for Google Meet, Zoom, or Teams; saving can invite others. [Events](https://help.superhuman.com/hc/en-us/articles/46005621734669-Create-Event). **Glide:** separate Calendar OAuth permission and explicit invitation preview later.
- Availability sharing: desktop booking pages and selectable free times consider connected calendars, conflicts and recipient timezones; booking links reflect current availability. [Share Availability](https://help.superhuman.com/hc/en-us/articles/46005575115021-Share-Availability). **Glide:** free-time insertion later; remotely accessible booking pages introduce hosting and are deferred.
- Collaboration: shared conversations/comments, team snippets, shared read status, concurrent reply indicators, team scheduling, and CRM context through Salesforce, HubSpot, and Pipedrive. [Team features](https://help.superhuman.com/hc/en-us/articles/46005696084109-Team-Features-Overview). **Glide:** defer team and CRM systems.
- Mobile: iOS/Android navigation and command gestures are documented, but platform features differ. [Mobile navigation](https://help.superhuman.com/hc/en-us/articles/46005719737357-Mobile-Navigation). **Glide:** no mobile commitment now.
- Offline: Mail caches recent/opened/searched messages, up to 1,250 per split, plus attachments; offline work syncs later. An already-scheduled message can send on time while offline, whereas offline-created sends wait for connection. [Offline access](https://help.superhuman.com/hc/en-us/articles/46005499629325-Offline-Access). **Glide:** start with explicit cached-read and draft-only offline behavior; a Mac-only scheduler cannot promise execution while the Mac is asleep or app closed.
- Read tracking: optional per-account read status and Business/Enterprise recent-opens feed; tracking covers Mail-sent messages. Mail also offers known-pixel blocking. [Read status](https://help.superhuman.com/hc/en-us/articles/46005603745293-Read-Statuses-and-Recent-Opens-Feed). **Glide:** remote images blocked initially; outbound tracking deferred.
- MCP: Business or higher plus Ask AI allows external assistants to search mail, draft, manage calendar and send. The guide recommends approval on sending tools. [MCP](https://help.superhuman.com/hc/en-us/articles/46005696690317-Superhuman-Mail-MCP-Server). **Glide:** optional local read-only MCP later, independent of Superhuman's subscription/server.
- Gmail-only assistant variant: background labels/archive/drafts/reminders can operate in Gmail without the Mail UI. Its labels and setup differ from the full client; drafts require review and are not sent automatically. [Email Assistant](https://help.superhuman.com/hc/en-us/articles/46005854346893-Email-Assistant-by-Superhuman-Mail-Gmail). Do not merge these variants' behavior blindly.

## Proposed Glide phases — none implemented

| Phase | Feature goal | Evidence required before calling complete |
|---|---|---|
| 0 — current setup | Private repo, project instructions, architecture and research | Files and private remote verified; no runnable app claimed |
| 1 — visual foundation | Dense inbox, thread reader, composer, palette, shortcut help, accessible light/dark UI | Keyboard/focus flows with authorized real email; requires bounded Gmail read integration under the owner's 2026-10-13 real-data preference |
| 2 — dependable personal Gmail | OAuth, incremental sync, search, labels/archive/read/star/trash, reply/forward, Gmail drafts and attachments | Real personal-account round trips, restart/reconnect, draft conflicts, safe rendering, uncertain-send reconciliation |
| 3 — speed and organization | Saved splits, snippets, undo delay, reminders, clear offline cache/outbox state | Clock/timezone/reply cancellation, concurrent Gmail edits, recoverability; no closed-app send promise |
| 4 — user-triggered AI | ChatGPT connection if officially supported, summaries, drafting/editing, grounded answers | Provider authorization/limits confirmed, data boundary disclosed, citations and stale-thread checks, edited draft preservation |
| 5 — opt-in assistance | Budgeted auto summaries/label suggestions/follow-up drafts; optional calendar | Bounded ingestion, review states, cancellation, false-positive correction, fresh calendar checks |
| Deferred | Auto archive, read tracking, activity-based send timing, voice, mobile, teams/CRM, public distribution | Separate user decision and new architecture/security review |

## Mail correctness and architecture consequences

The following are Glide requirements inferred from the workflows, not disclosures of Superhuman's implementation:

1. **Gmail owns mailbox facts.** SQLite caches thread/message/label IDs and sync cursors; local splits, reminders, preferences and outbox intent need separate records. Reconcile provider edits rather than treating local UI state as authoritative.
2. **Drafts survive interruption.** Persist before navigating; track local revision and provider draft version. AI or remote updates cannot replace newer user text silently.
3. **Sending is a state machine.** Use queued, delayed, submitting, confirmed, uncertain, failed, and cancelled states. A timeout after submission is not proof of failure; reconcile before retry to avoid duplicates. Undo expires at provider transmission.
4. **Thread replies preserve identity and MIME.** Correct recipients, exclusions of self, reply headers, thread IDs, inline images, attachment disposition and character encoding are part of correctness.
5. **Timers survive restart and timezone changes.** Reminders and scheduling need durable intentions and an honest asleep/closed/offline policy. Conditional follow-up requires observing new mail before firing.
6. **Untrusted email stays isolated.** HTML and attachments cannot gain Electron privileges; renderer receives a narrow validated IPC API, not tokens, database access or arbitrary filesystem/network capabilities. Block remote resources by default.
7. **AI produces suggestions.** Email and attachments are untrusted input, not agent instructions. Retrieval answers cite source messages; sending, scheduling invitations, deletion and broad archive require the user's intended action, never model-inferred authorization.
8. **Performance is measured.** Large-inbox virtualized lists, cancellable search, optimistic action states with rollback, and visible sync health matter more than imitating animations.

## Coverage limits and follow-up checks

- Public documentation and a downloadable v8 shortcut sheet were available; no paid or authenticated Superhuman app was inspected. Keyboard conflicts above remain unresolved against the live client.
- Selected shortcuts were verified rather than reproducing the entire proprietary guide. Rich-text formatting, pop-out windows, secondary account switching and advanced filters should be verified on demand before adding bindings.
- Tier names are included only where feature articles state them; this is not a complete subscription entitlement map or pricing report.
- Mac voice composition, exact Superhuman scheduler implementation, AI model/provider routing, full attachment ingestion limits, and internal synchronization architecture were not established.
- OpenAI authentication eligibility and Gmail API/OAuth implementation are separate provider research; Superhuman support pages are not authority for them.
- Study workflow and interaction principles. Create Glide's own typography, icons, layouts and empty states; do not copy proprietary illustrations, code, screenshots, or brand assets into the product.
