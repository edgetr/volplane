# Documentation ownership

Read this before adding, moving or splitting documentation, or deciding which file a new rule or detail belongs in. The ownership rule itself is in the root [AGENTS.md](../../AGENTS.md) ("Documentation ownership").

| File | Owns |
| --- | --- |
| `AGENTS.md` | always-on rules and the map |
| `docs/agents/` | the full rules by area |
| `docs/agents/documentation.md` | this table |
| `src/main/*/AGENTS.md` | each folder's invariants |
| `CLAUDE.md` | Claude-specific notes; imports `AGENTS.md` |
| `CLAUDE.local.md` | untracked, never committed: this machine's accounts, the Windows test laptop, the development mailbox's address |
| `README.md` | short status, building with your own Google client, entry points |
| `CONTRIBUTING.md`, `.github/` | how outside contributions work, the code map for contributors, PR and issue templates |
| `SECURITY.md` | reporting vulnerabilities and the public threat model |
| `LICENSE`, `THIRD_PARTY_NOTICES.md` | GPL-3.0 and the notices for adapted third-party work |
| `docs/implementation/` | plan, steps, manifest, PROCESS, SCOPE_CHANGE (owner decision log) |
| `docs/design/DESIGN.md` | design language. The volplane.me section owns the marketing site; the rest owns the app where they differ |
| `docs/research/` | dated primary-source findings (Superhuman reference, integrations, verification) |
