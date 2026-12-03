# Step 13 — Personal settings, notifications and desktop conveniences

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

One personal Gmail account has clear connection/recovery/settings, private notifications and practical local desktop controls.

## Research and sources

- [Native notifications](https://www.electronjs.org/docs/latest/api/notification)
- [Local print and PDF](https://www.electronjs.org/docs/latest/api/web-contents)
- [Verified sender identities](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings.sendAs/list)

## Implementation and ownership

- Keep one connected Gmail account and the existing account/credential/repository owners. Settings persist theme/density/zoom, connection/recovery and notification privacy policies; counterpart accounts are only for delivery verification.
- Expose verified account and authorized From identities without inventing aliases or requiring a second connected mailbox. Finish mail-derived contact copy/search/compose and local print/private PDF of selected messages.
- Deliver OS notifications/badges according to preferences and current account/thread state, with honest denied-permission and offline behavior. No Grammarly service, vacation responder/settings grants, auto-Bcc, external enrichment or enterprise administration.

## Product Design and UI guidance

R08 settings hierarchy, R01 inbox and R04 contact context. Preserve field-guide tokens, compact original Volplane branding and Superhuman-inspired visuals; capture dedicated notification/print/recovery states.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S13-C01 | Connection/disconnect/reconnect and settings survive restart; a cancelled Google or AI request cannot repopulate cleared state. Account/From, cache, drafts and AI context retain correct stable identity. | gmail_read, security |
| S13-C02 | A real received message triggers exactly one configured native notification; click opens its correct account/thread, private previews and badge counts follow settings, and denied OS permission is honest. | desktop, gmail_read |
| S13-C03 | Verified authorized From identity is shown before send and agrees with real recipient headers. Private print/PDF contains only selected expanded messages, with a user-selected destination and safe links/content. No new alias is created. | gmail_recipient, desktop |
| S13-C04 | Theme/density/zoom and privacy preferences persist. Contacts derive only from real correspondence; copy/search/compose opens the correct address/thread and no paid service or hidden network enrichment is invoked. | desktop, security |
| S13-C05 | Onboarding/settings/contact/notification/permission/recovery states pass keyboard, visible-focus and light/dark native screenshot review with no unrelated integrations or roadmap controls. | visual, desktop |

## Assigned personal feature closure

- **F014 — Desktop notifications / badges:** A fresh real message triggers the intended native notification exactly once; clicking opens the correct account/thread; settings and denied OS permission are honest. Define app-running limits and private preview policy.
- **F015 — Print / PDF:** Print-preview and a local private PDF contain exactly the selected/expanded mail, valid Unicode, dates, and no app controls; keep output outside Git.
- **F018 — Authorized From identities:** Display the actual verified account and provider-authorized From identities; default to the connected primary identity if no alias exists. Reject invented/unauthorized From values and verify real recipient headers. Do not create aliases or require a second connected account.

## Review

Reviewer focus: **Verify returned account/From and real notification/receipt. Reject unnecessary integrations, leaked previews and cross-account stale state.**

External gate: OS notification consent and a verified authorized From are required for their actual journeys; no paid provider or second connected account is required.
