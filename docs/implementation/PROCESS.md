# How a step is accepted

Replaces the earlier AUTONOMOUS, EVIDENCE, IN_APP and AUTHORING_VERIFICATION documents and the Codex-specific runner/controller/transition tooling (archived privately on 2026-10-16 under `archive/2026-10-16-codex-governance/` in the evidence root, with SHA-256 sums). Steps 01–08 keep their original receipts; they were accepted by that tooling and remain valid history.

## Rules that do not change

- Real mail and real integrations prove acceptance. Isolated synthetic inputs are only for things that cannot be produced safely with real mail (malicious HTML/IPC, faults, ambiguous sends); label them as supplemental.
- Mail testing happens only between the owner's verified mailboxes (the development mailbox connected in Volplane, `g.egesuren@gmail.com` as counterpart), with an opaque marker per run. No third-party recipients, no permanent deletion, no mass mailbox changes, no blind retry of an uncertain send. Record prior state and clean up.
- AI runs on the owner's own keys (Step 16). The zero-cost route is the OpenRouter free router with zero maximum prices; direct OpenAI or Anthropic checks need credit the owner has authorized. A missing credit is a blocker, not a reason to switch routes or pay.
- Git, publication and spending follow the root [AGENTS.md](../../AGENTS.md): changes go through a PR unless the owner says to push to main; no visibility changes, and no spending without an amount the owner names.
- Mail, credentials, captures, logs and databases stay outside Git with owner-only permissions. Never record tokens, codes, callback URLs or cookies, even privately.

## Loop

1. Implement the step's scope (step file + manifest). Run `npm run typecheck`, `npm test`, `npm run test:native`, `npm run test:desktop` and `npm run package:mac` as relevant.
2. Execute every acceptance row on the current build with real accounts and save evidence in `step_XX/` of the evidence root (default `~/Library/Application Support/Glide-Personal-Implementation/`, override with `GLIDE_IMPLEMENTATION_EVIDENCE`). Files are mode 0600, directories 0700.
3. A fresh reviewer agent that did not write the code opens the evidence, reads the source and reproduces the critical journeys. It writes `review.md` with a pass/fail verdict and findings (P0–P3). It does not edit source.
4. Fix any P0/P1/P2 finding, refresh affected evidence and get a fresh review.
5. Write `step_XX/receipt.draft.json` and seal it: `node --experimental-strip-types docs/implementation/tools/receipt.ts seal XX`. Sealing refuses missing or extra criterion/feature IDs, non-passed rows, missing evidence, group/world-readable files, same implementer/reviewer, a non-pass verdict, unresolved P0–P2 and missing cleanup. `check XX` re-verifies hashes later; `status` lists all steps.

Draft shape:

```json
{
  "step": 10,
  "source": { "head": "<git HEAD>", "fingerprint": "<receipt.ts fingerprint>", "build": "<app.asar sha256>" },
  "criteria": [{ "id": "S10-C01", "status": "passed", "evidence": ["evidence/signin.json"], "notes": "observed result" }],
  "features": [],
  "implementer": "root",
  "reviewer": { "id": "review-step10-1", "verdict": "pass", "report": "review.md" },
  "findings": [{ "severity": "P3", "summary": "…", "resolved": false }],
  "cleanup": "what was restored or intentionally retained"
}
```

## What evidence proves

| Kind | Proves | Does not prove |
| --- | --- | --- |
| command | an executed check and its exit/result | live UI or provider behavior |
| desktop | actual Electron behavior | the packaged binary, unless captured from it |
| visual | inspected native screenshot vs reference | persistence, delivery or inference |
| gmail_read | authenticated Gmail state returned to Volplane | sending or receipt |
| gmail_sender / gmail_recipient | submission + Sent reconciliation / destination headers correlated by marker and Message-ID | later workflows |
| ai_completed | a real request reaching `response.completed`, compared with its sources | factual grounding beyond those sources |
| security | an inspected boundary and an exercised prevention | absence of all vulnerabilities |
| packaged | the exact local `.app` identity and runtime checks | public release or other CPUs |
| timer / soak | real elapsed deadlines / a real two-hour run on the exact build | unlimited reliability |

Send proof: verified From → journaled operation → submission and Sent reconciliation → recipient headers → correlated reply back in Volplane. AI proof: authorized request → streamed output → `response.completed` → comparison with the selected sources or draft revisions.
