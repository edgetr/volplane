# Mail organization and startup, 0.3.0

Owner request, 2026-10-19: add open at startup within an existing Settings tab; add Auto organize under AI using the selected AI provider (confirmed by the owner), creating useful Splits such as School, Work and Important; allow sender-based Splits; add an optional 30-day cleanup of unimportant mail; mark conversations read when opened by Enter or click, with the read command becoming Mark unread afterward. Review, repair findings, mark Merge Ready, merge the PR and publish 0.3.0 for the updater.

Startup uses macOS login-item registration from Appearance. macOS is authoritative and failures are reported; development Electron is never registered as Volplane.

Organization is opt-in and uses the selected provider/model and its mail-sharing consent. Model output can only create bounded local Splits from sender addresses main admitted from the downloaded inbox. Existing Splits remain user-owned. Important continues to use Gmail's classification and the user's local corrections. Saved sender predicates include future matching inbox mail automatically.

Cleanup is opt-in and moves eligible mail to Trash through the existing operation journal and bulk-action owner, with Undo. Eligible mail is read promotional/social inbox mail older than 30 days. Unread, starred, important, sent and draft mail, active timers and custom Splits are protected. Fresh provider state is checked before submission. No permanent-delete capability is added. Automatic work runs only while Volplane can execute.

Opening mail uses the same journaled read action as U. Selecting or hovering alone does not mark mail read. Failed reads remain visible as failures; stale opening results cannot mark an abandoned conversation read or take focus.

Validation distinguishes isolated tests, native SQLite checks, Electron journeys, authenticated Gmail checks, completed paid inference and the signed packaged release. No paid inference is authorized by this request.

Owner follow-ups: keep Volplane AI professional and non-flirtatious, answer in the question's language, and make AI chat-history deletion visible with Undo. Standalone greetings send no mailbox content, earlier answers or mail tools; a greeting followed by a mail request retains normal retrieval. Successful action toasts dismiss after a few seconds even when unrelated earlier operations need review. Errors and unresolved operations remain visible.

## Noise inbox (2026-10-22)

Noise is a third built-in split beside Important and Other. The owner chose AI-only sorting for unsolicited sales outreach, casual product pitches, promotional recommendations and offers to sell something at a price. No keyword, sender or Gmail category rule classifies Noise. Receipts, invoices, order updates, security notices and wanted conversations are excluded by the model's instructions; uncertainty should stay out of Noise.

Settings → AI → Auto organize → Sort new mail by topic includes Noise in the existing bounded request, using the selected provider/model and the account's consent. It starts a week back, at most every two minutes after sync, with the same cancellation, cost disclosure and failure backoff. Each conversation includes up to 1,200 characters of its latest incoming message and whether it contains a sent reply. Noise needs no minimum conversation count. Existing recent topic assignments are evaluated once for Noise; a new incoming message is evaluated again. Manual Move to Split choices and retired assignments stay excluded.

The classification is local, account-qualified, and bound to the source message; a newer reply invalidates it, including while inference is running. Noise is separate from Important and Other; Inbox remains the complete inbox overview and custom sender splits may overlap. More and the command palette expose Move to Noise, Not Noise and Use automatic sorting. Corrections survive restart and take precedence over AI; Not Noise follows the mailbox's importance. No provider labels, trash policy, or credentials change.

Schema 16 adds the split once, preserving existing splits, even a full set of 30 or a custom split whose ID is `noise`. The total split limit becomes 31. AI settings stay as the user set them.

Verification: isolated provider-response checks cover consent, a terminal classification into Noise, bounded IDs, manual precedence and source-message races. Native SQLite checks cover schema 15 → 16, a full workflow and an ID collision. `tests/live/noise-check.mjs` exercised a private copy of the real cache through Electron: the tab, setup link, both correction commands, keyboard/click Undo, acknowledged corrections after process restart, and light/dark views. It makes no inference or provider writes and exits its isolated process directly after acknowledgements. Live inference quality and authenticated provider behavior are not established by that check.
