---
sut_path: /Users/michael/dev/pi-extensions
commit: 308812a05721ba8516d3e9a3148a857a549bfc4b
updated: 2026-12-16
external_references: null
---

# Implementability

**Refinement.** No cleanup latency target appears in the runner contract. Release a synthetic close gate before expecting completion, and check the result and absence of suffix reads. Use the first failure's wall-clock window, not a newly assumed monotonic budget. Check feedback with a fresh file reader before a repeat can mask loss.

## pi-feedback pass (2026-12-16)

- **`feedback-compaction-crash-recovers`** first assumed node termination faults, which are disabled by default. Refinement: run the compactor as a child of the workload and SIGKILL it at an SDK-drawn time. Check reclaim by calling `compactLedger` with a `now` 11 minutes later, rather than waiting `ORPHAN_AGE` in real time. Applied to the evidence file.
- **`feedback-sync-resolves-once`** depends on clock jitter for the skew case. `syncTriage` takes no clock argument. Refinement: seed a `pr-opened` row stamped in the future, as the probe did. Applied.
- **`feedback-read-during-compaction-complete`** needs exhaustion to be reachable. Refinement: a custom fault that loops forced compactions. Applied. Inode reuse needs a Linux filesystem; added to the topology.
- **`feedback-triage-cleans-workspace`** and the triage properties need git, a bare remote, the scripted provider and a fake `gh` in the client image. The topology section now lists them. Everything is offline.
- **`feedback-suppression-holds-until-later-session`** needs an oracle of true session start times. Only a workload that drives the fake Pi (library mode) knows them. With real Pi the UUIDv7 session ID encodes creation time, but that would make the oracle depend on the answer to the open question.
- **`feedback-user-report-links-prior-failures`** needs a command delivered while an append is pending. That is feasible in library mode with a delaying reader or writer, and impractical in the real TUI.
- **`feedback-footer-matches-selection`** as a Bombadil spec needs `/feedback triage` to finish without a model. Set `PI_FEEDBACK_TRIAGE_EXTENSIONS` to the scripted fixture, or seed the ledger and use `/compact` and reports as triggers instead.
- **`feedback-call-counts-exactly-once`**: the after-write failure path has no seam. A compactor loop can push `appendRows` past 10 attempts, but that is slow to reach. Recorded as a constraint, no change.

## Assumptions

Fixtures are independent and no account or provider is required.

## Open Questions

No hosted runner has been validated.
