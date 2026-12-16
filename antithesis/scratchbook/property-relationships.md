---
sut_path: /Users/michael/dev/pi-extensions
commit: 308812a05721ba8516d3e9a3148a857a549bfc4b
updated: 2026-12-16
external_references: null
---

# Relationships

The following are suspected shared causes, not logical implications.

## Durable state

- `feedback-recorded-means-readable` precedes `feedback-replay-idempotent`: replay cannot reconstruct a report no reader sees.
- `peers-repair-resumes` and `skills-reject-unreadable-state` distinguish a recoverable journal from a file that should not be overwritten. Neither proves atomicity under multiple writers.

## Ownership and progress

- `peers-uncertain-send` concerns sender knowledge; `peers-waiter-released` concerns receiver progress. An acknowledgment is not evidence that the waiter finished.
- `claude-first-result-wins` determines what failure Pi observes. `retry-respects-deadline` constrains when another turn is legal; `retry-resumes-when-idle` needs a positive witness as well.
- `skills-registry-ownership` and `coffee-late-child-ignored` both distinguish current and obsolete owners. Use a delayed shutdown after replacement in both.

## Context fidelity

- `history-branch-isolation` rules out stale sources, not wrong scores or damaged text. `history-unicode-regex-counts` and `history-unicode-clipping` exercise the same scalar/code-unit mismatch in separate operations.
- `scrollback-owner-crossing` exercises a schedule for `scrollback-reply-continuity`; reaching it does not prove transcript integrity. `vim-pending-resize` shares the resize stimulus but has an independent editor oracle.

## Feedback ledger, triage and footer (2026-12-16)

The following are suspected shared causes, not logical implications.

### Compaction and reads

- `feedback-compaction-row-exactly-once`, `feedback-read-during-compaction-complete` and `feedback-compaction-crash-recovers` share the move-aside protocol (`compact.ts:287-318`, `ledger.ts:449-603`). Run them in one template with one set of compactor and appender processes. A loss in `feedback-compaction-row-exactly-once` at quiescence probably shows up first as an incomplete read in `feedback-read-during-compaction-complete`.
- `feedback-compaction-preserves-queue` and `feedback-compaction-keeps-triage-choice` are pure before/after oracles over the same compaction. `feedback-compaction-keeps-triage-choice` is not implied by `feedback-compaction-preserves-queue`: the probe left `deriveGroups` unchanged apart from `excluded` and still changed the selection.
- `feedback-recorded-means-readable` precedes all of these: a row nobody can read can't be preserved.

### Triage pipeline

- `feedback-suppression-holds-until-later-session` and `feedback-compaction-keeps-triage-choice` both depend on how `sessionStarts` dates a session. The user answered "session creation" (`872655ff`): a UUIDv7 ID's time, else the first ledger row, so compaction now needs to keep the first row only of non-UUIDv7 sessions.
- `feedback-sync-resolves-once` depends on `feedback-read-during-compaction-complete`: a sync that misses an earlier `resolve` writes another. It also affects `feedback-replay-idempotent`'s territory, because a second `resolve` with a new ID is not a copy and does change the projection.
- `feedback-triage-cleans-workspace`, `feedback-triage-one-run-per-group` and `feedback-triage-gives-up-after-three` share the run lifecycle in `triage-run.ts:511-544` (`triageLocked` and `runTriage`, since `a36aca39`). Stopping a run mid-way exercises the first. Two runs at once exercise the second. Since `a36aca39` the triage lock links them: the next run sweeps a killed run's workspace only while holding the lock, and the same lock refuses a concurrent run or sync (`feedback-sync-resolves-once`).
- `feedback-triage-cycle-completes` is the liveness witness for this cluster. Without it, the safety properties above can pass vacuously.
- `feedback-triage-evidence-fenced` is independent of timing. It shares only the input path.

### Links and counts

- `feedback-linked-report-not-record` and `feedback-user-report-links-prior-failures` share `links.ts`. The first is about the projection, the second about which links are written.
- `feedback-call-counts-exactly-once` feeds the rates that `feedback-sync-resolves-once` damages. Both distort `rateBeforeResolve` by different routes.

### Footer and registration

- `feedback-footer-latest-wins` dominates the ordering part of `feedback-footer-matches-selection`. The latter adds the rendered TUI and the selection oracle.
- `feedback-footer-matches-selection` uses the same `selectCandidate` as triage, so a lifted suppression (`feedback-compaction-keeps-triage-choice`) also shows a wrong `●`.
- `feedback-area-reregisters-on-change` is independent of the ledger.

## Assumptions

Shared schedules are useful for replay, not grounds for merging failure signals.

## Open Questions

No dependencies require a fixed execution order between independent test cases.
