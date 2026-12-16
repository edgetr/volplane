---
name: volplane-release
description: Ship a ready Volplane PR or a requested release from main. Use for “merge and release”, “ship this update”, a Mac release, a Windows follow-up, or release verification. Checks scope, publishes through the repository scripts, and verifies the public downloads and updater feeds. Ordinary commits, PR creation, and local app installs have separate workflows.
---

# Volplane release

Work in the Volplane repository. Read `AGENTS.md`, `docs/agents/platforms.md`, `docs/agents/verification.md` and the relevant change guides. Use the current `scripts/release.mjs` as the authority for publishing. Never publish to the private archive.

Honor the requested scope. A request to merge and ship a ready PR covers the squash merge and applicable release work. A release from main leaves open PRs alone. A status check is read-only. For a dry run, keep preparation edits in a temporary checkout and skip commits, merges, pushes and publishing. Invoking the skill alone without a clear target or intent starts with inspection.

## 1. Identify what needs shipping

- Fetch origin branches and tags. Check the public repository, working tree, active worktrees and the target PR's exact head, base, files, mergeability, independent review and checks. Resolve any ambiguity about the target before changing anything.
- Inspect the latest GitHub release, its tag commit, both updater feeds and any recorded Windows source. Compare the PR against its base and the intended desktop release against the last shipped source **per platform**. Windows can lag several releases. Surface unrelated unreleased app changes before including them.
- Follow the Mac and Windows source sync rules before work and after pushes on authorized machines. Preserve dirty files and unique commits. If the other machine is unavailable, report the gap. Use Windows CI for eligible checks.

| What changed | Work to perform |
| --- | --- |
| Only docs, skills or tests | Complete the requested merge and cleanup. Skip app publishing. |
| Website or Vercel configuration | Verify the automatic production deployment and affected routes. |
| Shipped app, runtime dependencies, assets, packaging or updater | Prepare the requested desktop platforms. Check shared changes on both. |
| Windows catching up to the latest Mac release | Use the existing release and Windows follow-up path below. |

Combine applicable rows. A site-only PR should not accidentally release unrelated desktop changes.

## 2. Prepare and land the reviewed source

- If the requested changes have already shipped, verify the published build and skip the bump. For a new desktop version, check `package.json`, the lockfile, tags, published versions and `docs/releases/<version>.md`. Reuse a prepared, unreleased version. Otherwise use the owner's requested version or the next unused patch for a routine update. Use `npm version <version> --no-git-tag-version` and write concise user-facing notes, including any manual upgrade step. Keep the Windows carry-over notice in the script's hands.
- Make preparation edits on the target PR before merging, or follow the repo's small-change rules for an authorized main release. Review the complete staged diff for secrets, private data, unrelated files and whitespace. Recheck the changed head after any edits. Never merge a different head based on previous checks.
- Verify focused tests and the applicable release checks. For desktop builds run or verify `npm run typecheck`, `npm test`, `npm run test:native`, `npm run build`, `npm run test:desktop` and the platform package command. Confirm Windows checks on the intended source before shipping Windows. Distinguish CI from actual sign-in, delivery and inference. Windows checks gate Windows only. Respect any explicit requirement to ship together.
- When authorized to merge, squash into main, switch back to main, fetch and fast-forward. Verify the squash SHA. Remove only the merged branch and its clean, inactive worktree. Follow the host's PR tooling and waiting rules. Check for intervening changes before building.
- Publish new versions from clean `main` equal to `origin/main`. If unrelated local files would block the script, use a clean temporary clone of the public origin at the verified commit outside the project and install locked dependencies there. Keep user work intact. Never move a published tag.

## 3. Publish only the requested platforms

Check GitHub access, Node and locked dependencies. Use the configured production `VOLPLANE_GOOGLE_CLIENT` outside the checkout. Mac needs an Apple Developer ID Application identity and working notarization credentials (default profile `volplane-notary`). Windows builds need the production `VOLPLANE_UPDATE_KEY` outside the checkout. Keep credentials and private paths out of logs and Git.

| Situation | Command and effect |
| --- | --- |
| New Mac version, Windows stays on its last verified build | `npm run release:mac` carries forward all three Windows files unchanged. If missing, investigate. Use `--no-windows` only for an explicitly authorized release without Windows downloads. |
| New version ready for both platforms | `npm run release` on the signing Mac after Windows verification. |
| Windows follow-up | On the signing Mac in a clean checkout of the latest release tag, run `npm run release:win`. This replaces only the Windows assets and updates the notes. For an explicitly approved and verified descendant at HEAD, use `npm run release:win -- --windows-source=<full-SHA>`. Keep the Mac tag fixed. |

For a requested build rehearsal append `-- --dry-run` (one npm separator for all flags). It can still submit to Apple. For a local Mac rehearsal without notarization add `--skip-notarize` only with `--dry-run`. Never run a rehearsal for a read-only check. Dry runs omit some publishing preconditions.

Before a Windows follow-up, compare the published Windows version, recorded source, notes, signature and asset digests with the intended build. If already current and consistent, report it as verified and stop. The script overwrites existing files even at the same version. Never replace an approved descendant with the Mac tag. Investigate missing, conflicting or partial evidence before any overwrite. A new fix for an already shipped Windows version normally needs a new version.

Let the script create and push the source tag, publish assets and manage release retention. It normally keeps three releases plus any protected carry source, retaining source tags. If interrupted, inspect local and remote tags, release state, asset hashes and feeds before retrying. A tag may already exist or Windows files may be partially replaced. Never blindly repeat a publish, delete tags, or treat an upload as verification.

## 4. Verify the public result

- For site changes confirm the Vercel production deployment matches the intended commit and check affected pages on https://volplane.me. Run any necessary CLI deployment from the repository root.
- For desktop releases confirm GitHub latest, source SHA, notes and asset digests. Follow the actual links from the homepage and https://volplane.me/download. Compare the served bytes to the release assets. Download both feeds from that release, check versions, referenced files, SHA-512 values and corresponding blockmaps. Keep temporary downloads outside Git.
- On Mac verify the downloaded DMG and the app mounted read-only inside it. Check bundle version, expected Developer ID team, `codesign --verify --strict` (also `--deep` for the app), `xcrun stapler validate` on both and Gatekeeper using `spctl -a -vv -t open --context context:primary-signature` for the DMG and `spctl -a -vv -t execute` for the app. Eject the image. Verify the updater ZIP separately.
- For carried Windows files compare all three hashes against the previous release and check the carry notice. For a Windows follow-up check that the carry notice was removed. For Windows updates verify the feed's Ed25519 signature against the production public key using `src/main/update-signature.ts`, check any source override and confirm unchanged Mac assets on follow-up. Distinguish the updater signature from Authenticode.
- Report the PR and squash SHA if applicable, cleanup and sync, release link and tag, actual Mac and Windows versions, signing and feed results, site verification, skips and precise blockers. Distinguish a downloadable build from a local installation. Replace the installed app only when requested, preserving user data and checking the installed signature and version.
