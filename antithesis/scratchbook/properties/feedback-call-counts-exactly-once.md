# feedback-call-counts-exactly-once

**Source:** `pi-feedback/calls.ts:24-73` (`createCallCounter`: `add`, `writeOne` re-adds on failure at 43-47, `flush` at 65-70), `pi-feedback/feedback.ts:626-634` (`agent_end` and `session_shutdown` flush), `feedback.ts:822-828` (counting), `pi-feedback/ledger.ts:338-359` (`appendEvent` makes a new ID on every call), `ledger.ts:469-486` (`appendRows` throws after 10 moved attempts). Found by the idempotency and failure-recovery passes.

**Claim under test:** `README.md:27`: counts are written at `agent_end` and `session_shutdown`, "so a crash loses at most the current run's counts. A failed write keeps the counts for the next attempt."

**Mechanism:** `flush` swaps `pending` for a new map and chains the write after any earlier flush, so `agent_end` and shutdown can't write one batch twice. A failed `appendEvent` puts the counts back. The retry is a new event with a new ID, so a failure *after* the bytes reached the ledger counts them twice. Those paths are: `appendRows` exhausting its 10 attempts after writing into moved files that a compactor carries forward (`ledger.ts:481-482`), or `isLive`'s `stat` or `handle.close()` throwing after a full write (`ledger.ts:454-466`). A failure *before* the write (permissions, `mkdir`) is safe.

**Invariant:** **Always** (`feedback-call-counts-exactly-once`). Once every flush has settled, for each session and tool the sum of `calls` across readable `calls` rows equals the counted calls, and the same holds for `failures`. The exception is a run lost to a crash before its `agent_end`, which the workload excludes because it knows the kill point. Always fits because a double count is wrong every time.

**Antithesis angle:** Partial failure after the write: compactors cycling during a flush, and a custom fault that makes the ledger directory briefly unreadable after the append. Process termination between `agent_end` and the write is the documented loss case.

**Instrumentation:** None exists. Proposed SUT-side **Sometimes** at `calls.ts:43` (`feedback-calls-requeued-after-failed-write`) to confirm the retry path ran. Missing.

**Existing local check:** `packages/pi-feedback/test/links.test.ts` › "writes each count once across agent_end and session_shutdown", "writes no calls row while recording is off or when nothing was called", "links a report to the run's failed call of the named tool and counts calls at agent_end". No test covers a failed write and its retry.

**Next local test:** Hegel with an injected failure before the write (`withBlockedAppend` in `test/property-fixture.ts`) covers the safe path. The after-write path needs a fault seam at `appendRows`, or Antithesis.

## Open Questions

- Is double counting after a write that failed late acceptable, given how rare those failures are? `(needs human input)`

### Investigation Log

#### Late write failures

- Examined: `calls.ts:40-48`, `ledger.ts:338-359`, `ledger.ts:449-486`, `README.md:27`.
- Found: the retry makes a new event ID, so readers can't remove the duplicate. The README promises only that the counts are kept.
- Not found: any promise of exactly-once counting.
- Conclusion: `(needs human input)`. The answer decides whether this is a property or a documented limitation.
