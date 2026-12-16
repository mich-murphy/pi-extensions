# feedback-compaction-crash-recovers

**Source:** `pi-feedback/compact.ts:25` (`ORPHAN_AGE` 10 minutes), `compact.ts:287-318`, `pi-feedback/ledger.ts:523-533` (`stagedPath`, `stagedAt`), `ledger.ts:584-603` (readers include every staged file). Found by the failure-recovery and lifecycle passes.

**Claim under test:** `README.md:75`: "the next compaction picks up one an interrupted compaction left behind."

**Kill points and expected recovery:**

| Kill after | Disk state | Reader | Recovery |
| --- | --- | --- | --- |
| `rename` (`compact.ts:298`) | live missing or new, staged holds every old row | reads staged plus live | a compaction after `ORPHAN_AGE` claims the staged file |
| part of `appendRows` (`312`) | live ends in a torn row; staged copy intact | skips the torn row, keeps the staged copy | as above; the next append adds a separator (`ledger.ts:377-410`) |
| `appendRows`, before `unlink` (`313`) | every row in both files | drops repeated IDs | as above |
| `unlink`, before the stamp (`314`) | clean | complete | the next session compacts again |

**Clock interaction:** `stagedAt` comes from the crashed compactor's clock. A clock that was ahead leaves an orphan unclaimed until real time passes it. Readers still see it, so nothing is lost, but the file stays. A forward jump makes a live compactor's staged file look orphaned to another compactor. The first then fails `readFile` or `unlink` with ENOENT (neither is guarded at `compact.ts:310-313`) and reports "Compacting it failed", while the second keeps the rows.

**Invariant:** **Always** (`feedback-compaction-crash-recovers`). After a compactor is killed at any point, `readLedger` returns every acknowledged ID. After a later compaction whose `now` is more than 10 minutes past the staged time, no staged file remains and every row is still present. Add **Sometimes** (`feedback-compaction-orphan-reclaimed`): a compaction claimed at least one file other than its own. Always fits loss. Sometimes shows the recovery path ran.

**Workload (refined after evaluation):** Spawn the compactor as a child process and send SIGKILL at a time drawn from the Antithesis SDK, so the observer survives. That avoids depending on container termination. To check reclaim without waiting 10 real minutes, call `compactLedger(file, now + 11 min, true)` as a library from the workload.

**Instrumentation:** None exists. The `feedback-compaction-orphan-reclaimed` Sometimes above is one SUT-side assertion at `compact.ts:303` (`others.some(Boolean)`), because the workload can't see which files a compactor claimed. Missing.

**Existing local check:** `packages/pi-feedback/test/compact.test.ts` › "reads and later compacts a staged file left by an interrupted compaction" (seeds a staged file with an ancient timestamp; nothing is killed); "compacts a torn tail without losing the next append or a complete staged row".

**Next local test:** Antithesis only (kills at arbitrary points plus clock jitter). A seeded local test can only enumerate the four table rows.

## Open Questions

None.
