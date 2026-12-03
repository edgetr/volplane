# Step 04 — Composer, durable drafts and conflict recovery

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

New/reply/forward drafts, formatting, recipients and attachments survive crashes and multi-window edits without data loss.

## Research and sources

- [Draft resources](https://developers.google.com/workspace/gmail/api/guides/drafts)
- [Replacement semantics](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/update)
- [Editor](https://tiptap.dev/docs/editor/getting-started/overview)

## Implementation and ownership

- Adopt only needed open-source Tiptap features after checking maintenance/license. One draft repository owns revisions across renderer windows.
- Persist edits before Saved, track provider draft ID versus contained message ID, serialize uploads, compare remote baseline before replacement and preserve both versions on conflict.
- Implement To/Cc/Bcc recipient validation, account/authorized From display, contact suggestions, rich text/plain alternative, links/quotes, drag/drop/file picker, save/discard and pop-out/pop-in.

## Product Design and UI guidance

R05 is the inspected clean composer. Keep compact recipient rows, a stable editor and bottom action row; do not copy the competitor footer or sample messages.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S04-C01 | Create/edit a real Gmail draft in Volplane and inspect it in Gmail; browser edits are detected without silently losing either version. | gmail_read, desktop |
| S04-C02 | Crash/restart and reopen; latest acknowledged local edits, recipient fields, Unicode, formatting and actual attachments survive. | desktop, command |
| S04-C03 | Two composer windows share one draft identity; closing/pop-in/out, concurrent edits and window switching never duplicate or overwrite it. The current product requires one Gmail account; the owned counterpart is a delivery-verification mailbox, not a second connected account requirement. | desktop, command |
| S04-C04 | Draft MIME round-trip preserves HTML/plain text, safe link/quote structure and actual attachment byte hashes; headers reject newline injection. | gmail_read, security |
| S04-C05 | Composer screenshots and keyboard checks cover Cc/Bcc, invalid address, attachment upload error, conflict, saving/offline and long recipients without clipping. | visual, desktop |

## Assigned personal feature closure

- **F020 — Durable drafts / editing:** Volplane must establish its own draft contract: persisted-before-saved, local revisions, provider IDs, crash recovery, offline editing, conflict visibility, attachment recovery, and deliberate discard. Prove real Gmail edits in both directions.

## Review

Reviewer focus: **Reject a fabricated CAS/ETag guarantee for Gmail drafts, lost acknowledged edits, unsafe HTML paste or independently owned per-window drafts.**

External gate: No external blocker is known from research; actual account/runtime access must still be verified.
