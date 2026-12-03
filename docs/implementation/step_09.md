# Step 09 — Reminders, snooze and local send later

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

Durable local timers, no-reply policies and scheduled drafts behave correctly while the app can execute.

## Research and sources

- [Reminder policy](https://help.superhuman.com/hc/en-us/articles/46005666142733-Remind-Me)
- [Local delay](https://help.superhuman.com/hc/en-us/articles/46005666743309-Undo)
- [Scheduling reference](https://help.superhuman.com/hc/en-us/articles/46005572688525-Smart-Send)

## Implementation and ownership

- Persist schedule instants, IANA display zone, condition, draft revision and state; expose pending/returned/overdue views and edit/cancel/someday.
- Before conditional firing, refresh relevant mail and record the last fully observed history/time cutoff. Cancel replies observed before provider handoff; Gmail has no atomic no-reply-plus-send transaction, so replies arriving after this cutoff may not prevent delivery and cannot recall it. Use the established send journal for due messages and preserve exactly the same uncertainty handling.
- Specify quit/sleep/offline/clock/DST/overdue behavior prominently. Local execution is not a guarantee while Mac/app is unavailable.

## Product Design and UI guidance

R06 reminder picker: natural-language/time choices with visible no-reply condition. Add an explicit local-execution disclosure. Hosted scheduling/booking is deferred until separately requested and is not part of this personal goal.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S09-C01 | A real reply before deadline cancels a conditional reminder/send; an unconditional reminder returns exactly once and can be edited/removed. | timer, gmail_read |
| S09-C02 | A real due scheduled draft is delivered while app runs; edit/cancel and replies observed before the recorded final-check/provider-handoff cutoff prevent obsolete submission. A reply arriving after handoff is handled honestly without claiming recall or atomic no-reply delivery. | timer, gmail_sender, gmail_recipient |
| S09-C03 | Quit/restart and sleep/offline across a deadline show a documented overdue state; resumption follows policy after refreshed mailbox context. | timer, desktop |
| S09-C04 | Timezone/DST and overdue calculations have focused boundary checks plus a real OS timezone and persisted UTC schedule input; no Calendar integration or OS-clock manipulation is required. | command, timer |
| S09-C05 | Native screenshots/recording show time input, conditional toggle, pending/returned views, local-execution disclosure and cancellation. | visual, desktop |

## Assigned personal feature closure

- **F032 — Remind Me / snooze:** Real reply-before-deadline cancels correctly; unconditional returns once. Test recurrence of app execution, restart, timezones/DST, missed deadlines, and provider reconciliation before firing. Clearly distinguish pending from returned views.
- **F033 — Local Send Later:** A durable local schedule delivers a real due draft while the Mac/app can execute; cancellation/editing/reply cutoff, restart, sleep/offline, timezone/DST and overdue recovery are verified. Clearly disclose app/Mac execution is required. No always-on hosted guarantee.

## Review

Reviewer focus: **Review real elapsed deadlines and refreshed conditions, not only a fake clock unit test.**

External gate: No external blocker is known from research; actual account/runtime access must still be verified.
