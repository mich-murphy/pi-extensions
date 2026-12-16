# feedback-read-during-compaction-complete

**Source:** `pi-feedback/ledger.ts:12` (`READ_ATTEMPTS = 5`), `ledger.ts:570-582` (`liveIdentity`), `ledger.ts:584-603` (`readLedger`). Callers: `feedback.ts:488-499` (`savedReportKeys`, duplicate detection), `footer.ts:32-43`, `triage-run.ts:458-478` (selection), `triage-sync.ts:39` (which PRs still need a resolve). Found by the concurrency and wildcard passes.

**Claim under test:** `README.md:75`: "Readers also read a moved-aside file". The property checks that a read overlapping compaction misses nothing.

**Mechanism:** `readLedger` records the live file's `dev:ino`, lists staged files, reads them, reads the live file, lists staged files again, reads any new ones, then compares the live identity. If the identity changed it retries, up to five attempts, and the fifth attempt returns whatever it read. Two weak points:

1. **Exhaustion.** Five identity changes during one read (back-to-back forced compactions, or several sessions starting together) return a read that was never confirmed consistent.
2. **Inode reuse.** The identity is a string snapshot, not an open handle. If the live inode is freed (renamed, then unlinked after append-back) and the filesystem hands the same number to a later live file, a full move cycle looks unchanged. Appenders are safe here, because their open handle keeps the inode allocated while `isLive` compares it.

**Consequences of a miss:** `savedReportKeys` misses a report and the tool writes a duplicate. `syncTriage` misses a `resolve` and writes another (see `feedback-sync-resolves-once`). The footer or triage selection acts on a partial ledger.

**Observations (offline probe, macOS APFS):** 6 rounds. In each, 2 compactor processes ran 8 forced compactions each, while one in-process appender and one reader looped. 573 reads, and none missed an ID acknowledged before the read began. This says nothing about Linux inode reuse.

**Invariant:** **Always** (`feedback-read-during-compaction-complete`). Each read contains every ID whose append resolved before the read started. Always fits because a missed acknowledged row is wrong in every read.

**Instrumentation:** None exists. Proposed SUT-side, both missing:

- `ledger.ts:592`, **Sometimes** (`feedback-read-retried-after-move`, `attempt > 1`). Shows that Antithesis found the overlap.
- `ledger.ts:592`, **Sometimes** (`feedback-read-retries-exhausted`, `attempt === READ_ATTEMPTS` and identity changed). Marks the dangerous fall-through as a replay anchor. The workload oracle decides whether the result was wrong.

**Exercising exhaustion (refined after evaluation):** Five identity changes inside one read is unlikely from session-start compactions alone. Add a custom fault that runs `compactLedger(file, now, true)` in a tight loop for a few seconds, so the `feedback-read-retries-exhausted` witness becomes reachable.

**Antithesis angle:** Thread pausing in the reader between its two staged-file listings while compactors cycle. Run on Linux, where ext4 and overlayfs reuse inode numbers.

**Existing local check:** none. The `compact.test.ts` read tests ("reads a row once when compaction has appended it back…", "reads and later compacts a staged file left by an interrupted compaction") read static states, not overlapping ones.

**Next local test:** Antithesis only. The failure needs specific schedules. A multi-process stress loop (the probe) is only a smoke test.

## Open Questions

- Can the identity snapshot repeat across a full move cycle (inode reuse) on the target filesystem? `(partial: the code compares only dev:ino strings; the macOS probe saw no miss; Linux reuse behaviour not tested)`

### Investigation Log

#### Inode reuse across a move cycle

- Examined: `ledger.ts:570-603`, `ledger.ts:434-447`, `compact.ts:298-313`.
- Found: the reader keeps no handle, so nothing pins the inode between its two `stat` calls. Appenders do pin it.
- Not found: a run on Linux. The probe ran on APFS only.
- Conclusion: `(partial)`. An Antithesis run on the Linux image answers it.
