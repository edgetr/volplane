# Product Design and Mobbin source map

Inspected public source screenshots, retrieved **2026-10-13**. Product: Superhuman Mail, web. Actual capture dates and native Mac interaction mechanics are unknown. Canonical links and original attributed local images are retained. These references contain source sample content, never owner mailbox captures or Volplane test fixtures.

## How to use this map

Read the numbered step’s chosen IDs. Inspect the actual pixels; use observed hierarchy/spacing/selection as the target with original Volplane branding. Fetch a dedicated source for each uncovered visual state, then compare a same-state actual Electron capture. Product Design audits/QA must evaluate working controls, typing/IME/focus, themes and errors. A source screenshot cannot close an implementation gate.

Search mismatches were intentionally recorded: commands searches returned an Ask AI panel or settings, calendar search returned a reminder overlay, snippets search returned emoji settings and a clean composer, and split search returned a creation toast. Only the actual visually inspected states below are cited as targets. No palette, snippets picker or split-settings match is invented.

## R01 — Inbox Navigation

[Original on Mobbin](https://mobbin.com/screens/794d4dae-d263-4883-a6e1-bdcce480ac8c)


**Observed:** Expanded mailbox navigation over dense inbox rows.

**Boundary:** No provider or focus behavior is proved.

## R02 — Selection And Shortcuts

[Original on Mobbin](https://mobbin.com/screens/0e821e22-026a-4641-a91b-ac63b0c9e4bc)


**Observed:** Checked full-width selected rows and contextual shortcut panel.

**Boundary:** Keyboard behavior was not operated in a live native client.

## R03 — Conversation Filter

[Original on Mobbin](https://mobbin.com/screens/26e7e85d-6f20-4100-9af8-6a051c118a2e)


**Observed:** A compact filter overlay with highlighted choice and key hints.

**Boundary:** A filter overlay is not a searchable command palette.

## R04 — Thread Reader

[Original on Mobbin](https://mobbin.com/screens/fc612c83-eeb2-459e-b8e5-f432214fc257)


**Observed:** Expanded message card within a thread; sender/time and reply suggestions, with a contact sidebar.

**Boundary:** No keyboard or provider behavior is proven.

## R05 — Composer

[Original on Mobbin](https://mobbin.com/screens/e8afe8fc-c828-46b6-a560-0330be7d74a6)


**Observed:** New Message editor with To field, message body, signature and a bottom Send/Send later/Remind me action row.

**Boundary:** This capture does not show a snippets picker despite the search query.

## R06 — Reminder Picker

[Original on Mobbin](https://mobbin.com/screens/fee3125f-ea21-4ae3-848d-65d3fa4cb48f)


**Observed:** Dark Remind me time picker over a composer, with a conditional no-reply option.

**Boundary:** No scheduler behavior or delivery guarantee is established.

## R07 — Ask Ai Panel

[Original on Mobbin](https://mobbin.com/screens/f82c4de7-e063-4c5d-a2b4-b4556f2c86cf)


**Observed:** Inbox with an Ask AI panel containing suggested questions and an input.

**Boundary:** Not a command palette; no cited answer is shown.

## R08 — Autocorrect Settings

[Original on Mobbin](https://mobbin.com/screens/ffdb98a9-053e-4749-975e-96dd619d4d19)


**Observed:** Autocorrect modal over a settings sidebar, language checkboxes and a master toggle.

**Boundary:** Does not show a command search dialog.

## R09 — Calendar Day

[Original on Mobbin](https://mobbin.com/flows/e34738b1-b15a-42ed-b07e-eed004d30816)


**Observed:** Day grid on the right with time rows and inbox retained on the left.

**Boundary:** No week view, event editor or invitation is shown.

## R10 — Calendar Settings

[Original on Mobbin](https://mobbin.com/flows/e34738b1-b15a-42ed-b07e-eed004d30816)


**Observed:** Calendar Settings modal with secondary timezone, meeting-link options and add-calendar controls.

**Boundary:** No authenticated calendar API round trip is established.

## R11 — Share Conversation

[Original on Mobbin](https://mobbin.com/flows/a50d5fee-1671-42cf-90a3-7b2d29ce1192)


**Observed:** Share Conversation dialog with recipient input, existing-access list and a Share action.

**Boundary:** Does not prove authorization or revocation.

## R12 — Ai Writing Profile

[Original on Mobbin](https://mobbin.com/flows/b13b3657-32fb-4ace-92b7-3ec362afabd3)


**Observed:** Write with AI settings form for job title, company, greeting and signoff.

**Boundary:** Does not show model inference or a Knowledge Base document.

## R13 — Reply Confirmation

[Original on Mobbin](https://mobbin.com/flows/d81cbc0a-d23f-47dc-9f63-919d0fdb75d0)


**Observed:** Original message and an outgoing reply, with a Reply sent / Undo toast.

**Boundary:** A competitor success toast is not Volplane receipt proof.

## Dedicated captures still required

Command search palette; search/attachments; split/snippet/signature settings; AI summary/inline prediction/cited answers/knowledge; calendar week/event/free-time/booking; notification/print/account recovery; voice; CRM; collaboration comments/shared drafts/presence; tracking activity; admin/keys; Outlook; iOS/Android. Each relevant step owns capture/inspection and must save a canonical source before claiming a faithful visual match. An unavailable source produces an explicit fidelity gap, not invented observed behavior.

See [field guide](../design/frontend-guide.html), [source manifest](../design/implementation-references.json) and [full feature research](../research/implementation-superhuman-2026-10-13.md). How a step is proved is in [PROCESS](PROCESS.md).
