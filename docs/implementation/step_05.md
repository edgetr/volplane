# Step 05 — Real delivery, reply/reply-all/forward and undo send

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

Every send mode delivers correctly between verified owned mailboxes; uncertainty never causes blind duplicate sends.

## Research and sources

- [MIME/base64url send](https://developers.google.com/workspace/gmail/api/guides/sending)
- [Reply thread requirements](https://developers.google.com/workspace/gmail/api/guides/threads)
- [Sending-limit uncertainty](https://developers.google.com/workspace/gmail/api/guides/handle-errors)
- [MIME/Bcc builder](https://nodemailer.com/extras/mailcomposer)

## Implementation and ownership

- Use the existing operation journal and Gmail adapter. Serialize a stable MIME Message-ID before submission; journal uncertain outcomes and reconcile before deliberate retry.
- Preserve Reply-To, In-Reply-To, References, Subject and provider thread association. Verify allowed From using sendAs; deduplicate recipients/exclude self appropriately.
- Preserve Bcc in the raw Gmail API handoff while checking recipient privacy. Implement durable local undo delay, separate send-and-archive outcomes, delivery errors/bounce visibility.

## Product Design and UI guidance

R05 composer actions and R13 reply/Undo feedback. The reference toast suggests placement only; the gate requires actual recipient proof.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S05-C01 | Deliver compose, reply, reply-all and forward between the verified development mailbox and g.egesuren@gmail.com; sender Sent plus destination inbox/headers prove each mode. | gmail_sender, gmail_recipient |
| S05-C02 | To/Cc/Bcc and approved From/Reply-To are correct at real recipients; ordinary recipients cannot see Bcc; attachments/Unicode match. | gmail_recipient, security |
| S05-C03 | Cancel within undo delay: no provider submission and no recipient copy. Expired undo does not claim recall; restart resumes/cancels according to durable policy. | timer, gmail_recipient |
| S05-C04 | An interrupted submission becomes uncertain, rfc822msgid reconciliation checks actual provider state, and repeated user actions/restart never create an automatic duplicate. | command, gmail_sender |
| S05-C05 | Recording shows draft → delayed outbox → confirmed sender state → received message → reply arriving in Volplane; errors and send/archive partial outcomes are visible. | visual, desktop, gmail_recipient |

## Assigned personal feature closure

- **F001 — Inbox triage / Mark Done:** Archive a dedicated real verification thread; compare Gmail labels; receive a real reply; show it returns; restart and verify. A combined send/archive must record the delivery and label outcomes separately.
- **F019 — Compose / reply / reply-all / forward:** Deliver each mode between verified owner-controlled addresses. Compare recipients, From, Reply-To, subject, threading headers, provider thread IDs, Unicode body, and recipient-visible content. Confirm real receipt, not only an API response.
- **F021 — Pop-out composition / draft and search:** One draft repository remains authoritative across windows. Verify opening/closing/switching does not duplicate the draft or discard edits; sender-frame validation applies to every window; cross-window edits and interrupted sends stay coherent. Exact legacy bindings need live verification.
- **F022 — Rich text / links / quotes:** Send a real formatted message; inspect received HTML/plain alternatives, links, quote nesting, clipboard cleanup, cursor selection, and native text undo. Keyboard shortcuts must follow editor context.
- **F023 — Attach / preview / download:** Round-trip owner-selected harmless real files with matching byte hashes; verify inline CID images, reply inclusion, forward preservation, removal, failed download, and safe user-chosen destinations. A download is not execution. Gmail size limits need separate primary API research.
- **F031 — Undo / delayed send:** A durable local countdown precedes the provider call. Cancelled mail must never appear at the recipient; expired undo must never imply recall. Test quit/restart and ambiguous submission separately.
- **F036 — Delivery errors / bounces:** Distinguish provider acceptance, receipt, bounce, known failure, and uncertain result. Never blindly retry after submission timeout. Record reconciliation evidence; unsafe duplicate-send faults may need isolated inputs plus a real normal-delivery receipt.

## Review

Reviewer focus: **Independently inspect real received headers/bytes and journal uncertainty. Never accept HTTP success or a Sent toast as complete delivery proof.**

External gate: No external blocker is known from research; actual account/runtime access must still be verified.
