---
sut_path: /Users/michael/dev/pi-extensions
commit: a0f95ca6e401cf376877b7d3ad6d930682315618
updated: 2026-12-15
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

## Assumptions

Shared schedules are useful for replay, not grounds for merging failure signals.

## Open Questions

No dependencies require a fixed execution order between independent test cases.
