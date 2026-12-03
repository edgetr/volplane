# Windows: Defender, Search indexing and the mail cache (2026-10-31)

Volplane 1.1.0, main-process runtime stream. Reasoning from how Volplane writes its cache and from
Microsoft's documented behaviour; **not yet measured on a Windows machine** (the test laptop was not
available for this task). The measurement to run is at the end.

## What Volplane writes

- The cache is `mail.sqlite3` with its `-wal` and `-shm` beside it, in Electron's user data folder,
  `%APPDATA%\Volplane` (Roaming). On Windows the whole file and WAL are encrypted (ChaCha20, AGENTS.md
  Storage), so their bytes look random to any scanner or indexer.
- SQLite opens the three files once at startup and keeps them open; writes go to the WAL
  (`synchronous = FULL`, one fsync per commit) and checkpoints copy pages into the main file.
- Chromium writes its own caches beside it (`Cache`, `Code Cache`, `GPUCache`, Dawn's caches).

## Findings

1. **Search indexing:** the Windows Search indexer's default scope is the user's libraries and the
   Start menu, with `%USERPROFILE%\AppData` excluded by its default rules, so the cache isn't
   indexed. A user who adds AppData would get nothing from it: the cache is encrypted. Nothing to change.
2. **Defender real-time protection** scans a file when it is opened, created or closed after a write,
   not on every write to a file kept open. Because SQLite keeps the cache open, steady-state sync
   should cost Defender little. The likely costs are:
   - startup, when the large `mail.sqlite3` (1.6 GB on the owner's Mac) and the WAL are opened;
   - each WAL reset after a checkpoint, and `-shm` re-creation after a restart.
   An exclusion would need administrator rights and weakens protection for files that hold mail
   from strangers, so Volplane should never add one or ask for one.
3. **Roaming profile:** `%APPDATA%` is the *Roaming* AppData. On a home PC nothing roams, but on a
   domain account with roaming profiles a 1+ GB cache (and Chromium's caches) would be copied at every
   sign-in and sign-out. Moving the cache to `%LOCALAPPDATA%` would need a migration and is a decision
   for a later step; it is recorded here, not changed.
4. **Taskbar badge and tray:** every sync step asked for the badge, and the tooltip and overlay icon
   were set again each time. They are now redrawn only when the count changes (`src/main/tray.ts`), and
   so is the Dock badge on macOS (`Desktop.badge`).

## Measurement to run on the Windows machine

With `VOLPLANE_USER_DATA` under `D:\volplane-port` (CLAUDE.md, Windows test machine) and a cache of
real size:

```powershell
New-MpPerformanceRecording -RecordTo D:\volplane-port\defender.etl   # start Volplane, wait for the first row, scroll, wait 2 min, quit, then press Enter
Get-MpPerformanceReport -Path D:\volplane-port\defender.etl -TopFiles 10 -TopProcesses 5 -TopScans 10
```

Compare the scan time charged to `Volplane.exe` with cold start to first row (`npm run perf`). Delete
the recording afterwards.
