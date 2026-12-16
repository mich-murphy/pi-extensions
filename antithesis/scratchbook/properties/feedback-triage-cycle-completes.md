# feedback-triage-cycle-completes

**Source:** `pi-feedback/triage-select.ts:64-76`, `pi-feedback/triage-run.ts:480-507`, `pi-feedback/triage-sync.ts:33-72`, `pi-feedback/queue.ts:116-130` (a new record reopens a resolved group), `queue.ts:156-165`. Added as a gap fill after the coverage-balance lens found that every new pi-feedback property was a safety property, with no positive witness that the pipeline does its job under faults.

**Claim under test:** `README.md:117-134` describes a cycle: a ready group is triaged, a `fix` verdict opens a pull request, `triage sync` resolves the group once it merges, and a later record reopens it as `regressed`.

**Invariant:** **Sometimes** (`feedback-triage-cycle-completes`). In some timeline, one group passes through ready → `triage` row with `pr-opened` → exactly one `resolve` naming the fake merge commit → a later record with `selectCandidate(...).why === "regressed"`, with faults active between the steps. Sometimes fits because the property is a meaningful state that should be reached at least once, not something every timeline must do. Without it the safety properties in this cluster can pass vacuously, for example if every run fails at `git fetch` or the gate.

**Workload:** Offline scripted model and fake `gh`, as in `test/triage-e2e.test.ts`. The fake `gh` reports `OPEN` and later `MERGED`. Pair it with `ANTITHESIS_STOP_FAULTS` before the sync step so the check runs mid-timeline.

**Instrumentation:** None exists. Workload-side. Optional SUT-side **Reachable** at `triage-sync.ts:64` (`feedback-sync-resolved-merged-pr`) would mark the resolve branch. Missing.

**Existing local check:** `packages/pi-feedback/test/triage-e2e.test.ts` › "a fix that passes the gate is pushed, opened as a PR, and resolved once merged" covers the first three steps with no faults. No test continues to a regression.

**Next local test:** Antithesis only as a witness. Locally, extending the e2e test with a later signal and `selectCandidate(...).why === "regressed"` is a deterministic regression check.

## Open Questions

None.
