# feedback-compaction-row-exactly-once

**Source:** `pi-feedback/compact.ts:271-318` (`claim`, `compactLedger`), `pi-feedback/ledger.ts:449-486` (`appendOnce`, `appendRows` retry while `isLive` is false), `ledger.ts:584-603` (`readLedger` drops repeated IDs), `compact.ts:97-127` (`readRows` drops repeated IDs). Found by the concurrency and idempotency passes. This merges two of the parent's candidates: "a row appended during compaction appears exactly once afterwards" and "a reader never sees one row ID twice".

**Claim under test:** `README.md:75`: compaction "moves the live file aside, rewrites its rows, and appends them back to a new live file, so rows written meanwhile aren't lost".

**Mechanism:** A compactor renames the live file to `ledger.jsonl.compact-<time>-<rand>` (`compact.ts:298`), reads every claimed file (`310`), appends the rewritten rows to a new live file (`312`), unlinks the claimed files (`313`) and stamps (`314-315`). An appender writes through an `a+` handle, then compares that handle's inode with the path's (`ledger.ts:434-447`). If they differ, it writes all its rows again to the new live file, up to 10 attempts. Two paths leave a second copy on disk with the same ID:

1. The appender's first write landed in the renamed file after the compactor read it. That write is lost, and the retry keeps one copy. If the write landed before the compactor read the file, the compactor's output and the retry both carry it.
2. A second compactor renames the live file while the first is still appending back. The first compactor's `appendRows` retries all its rows into the next live file, while the second compactor already holds part of them.

`readLedger` (`ledger.ts:597-600`) and the next compaction (`compact.ts:113`) keep the first row per ID. A reader therefore can't return one ID twice, so that half of the parent's candidate holds by construction and isn't a separate property.

**Observations (offline probe):** 15 rounds, each starting from a 3,000-row ledger, running 2 compactor processes and 4 appender processes (30 rows each) at once. 0 acknowledged rows lost, 0 compactor failures, no `.compact-` files left. Every round left duplicate lines on disk, which readers removed. Raw consumers (`jq`) see repeats between compactions. `README.md:77` lists "repeated rows" among what compaction removes, which allows them.

**Invariant:** **Always** (`feedback-compaction-row-exactly-once`). Once every appender and compactor has exited and one further forced compaction has run, `readLedger` returns each acknowledged ID exactly once with `skipped === 0`, and no staged file remains. Always fits because loss or a leftover is wrong on every quiescent check. Add **Sometimes** (`feedback-compaction-duplicate-copy-written`): before the final compaction, the raw line count exceeds the distinct ID count. This witness shows the retry path was exercised and isn't the oracle.

**Antithesis angle:** CPU modulation and thread pausing across processes between `rename` and `readFile` in the compactor, and between `write` and `isLive` in the appender. Two compactors claim one after the other. The once-a-day stamp check (`compact.ts:257-269`) races when two sessions start together.

**Instrumentation:** None exists. The workload observes everything. An optional SUT-side **Sometimes** at `ledger.ts:481-485` (`feedback-append-retried-after-move`, attempt > 1) would show the retry branch ran. It is missing.

**Existing local check:** `packages/pi-feedback/test/compact.test.ts` › "keeps rows appended while the ledger is being compacted" (one in-process compactor and 20 appends; checks the ID set and that no staged file remains, but not copies on disk or multiple compactors); "reads a row once when compaction has appended it back but not yet removed the staged file". `packages/pi-feedback/test/ledger-process.test.ts` › "preserves whole rows from independent concurrent POSIX writers" has writers but no compactor.

**Next local test:** Antithesis. A local multi-process vitest in the style of `ledger-process.test.ts`, with compactors added, is a cheap smoke test and is what the probe did.

## Open Questions

None.
