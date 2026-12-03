# Step 11 — On-demand AI writing, thread summaries and suggested replies

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

Useful opt-in AI works on selected real mail/drafts without losing edits, automatically sending mail or consuming paid API usage.

## Research and sources

- [Writing actions](https://help.superhuman.com/hc/en-us/articles/46005557122957-Write-with-AI)
- [Summaries](https://help.superhuman.com/hc/en-us/articles/46005642123917-Auto-Summarize)
- [Inline predictions](https://help.superhuman.com/hc/en-us/articles/46005685782669-Autocomplete)
- [Request constraints](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)

## Implementation and ownership

- Implement on-demand thread summaries, compose/rewrite/shorten/tone/translation and suggested replies using the step 10 connection and selected account model. Default to user-triggered requests; invalidate stale summaries when new replies arrive.
- Separate provisional suggestions from durable draft revisions. Send only the explicitly selected thread/draft scope; show selected connection/model, cancel, incomplete/limit/error and usage controls. AI never authorizes a send or mailbox mutation.
- Store only explicit owner-reviewed writing preferences locally, without automatic mailbox training or inferred personal facts. Use native spellcheck/correction respecting Turkish, IME and undo. Inline AI prediction and unattended inference are deferred.

## Product Design and UI guidance

R04 thread reader and R12 writing preferences, with R05 composer and R13 reply confirmation. Preserve saved Superhuman hierarchy and density; capture dedicated summary/rewrite/source/error states before claiming visual fidelity.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S11-C01 | Request a summary of a real selected thread; terminal completion and source comparison support its claims. A real new reply invalidates the cached summary; regeneration requires a new user request. Disabled AI and no-source/limit states are honest. | ai_completed, gmail_read |
| S11-C02 | Generate/rewrite/shorten/change tone/translate real draft text; edit during generation, cancel and apply selectively with undo. No user edit is lost or sent automatically. | ai_completed, desktop |
| S11-C03 | Generate editable suggested reply alternatives and verify selected account/model/source revisions. Explicit writing preferences survive restart, are editable/removable and affect real output without claiming perfect style replication. | ai_completed, security |
| S11-C04 | Cancelled/superseded requests, disconnect and plan limits cannot apply stale output or trigger paid fallback. Native spellcheck/language/undo and Turkish/IME preserve text and focus. | command, desktop |
| S11-C05 | Native captures show summary/reply/edit/apply/undo, scoped consent, selected connection/model, cancel/incomplete/limit/error and writing preferences with concise functional UI. | visual, desktop |

## Assigned personal feature closure

- **F029 — Native spellcheck / correction:** Use a maintained/native spelling path with supported enabled languages and reversible correction. Verify undo and Turkish/IME content/focus; no Grammarly subscription or proprietary prediction parity.
- **F037 — Write / edit / translate:** A completed real authorized Responses request acts on selected actual mail/draft context. Verify model/connection, stream completion, cancellation, superseded requests, undo, preserved user revisions, and provider failure. Generated text never authorizes send.
- **F038 — On-demand thread summaries:** A real completed user-triggered request summarizes the selected thread and links factual claims to exact message revisions. A new reply invalidates stale output; regeneration is user-triggered. AI-off, missing-source and plan-limit states are explicit; no unattended summarization requirement.
- **F039 — Suggested replies:** Real completed user-triggered inference produces editable reply alternatives for the selected thread. Insertion uses the correct draft mode and recipients without replacing existing user edits; no automatic send.
- **F041 — Explicit writing preferences:** Locally persisted owner-reviewed writing preferences are editable/removable and scoped correctly. Real output reflects the selected preferences without inferred personal facts, automatic mailbox training or perfect style claims; account partitioning and deletion hold.

## Review

Reviewer focus: **Inspect completed inference and actual source/draft revisions; reject incorrect factual claims, no-op controls and typing races.**

External gate: No external blocker is known from research; actual account/runtime access must still be verified.
