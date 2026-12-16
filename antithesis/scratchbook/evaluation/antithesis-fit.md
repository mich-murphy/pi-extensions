---
sut_path: /Users/michael/dev/pi-extensions
commit: 308812a05721ba8516d3e9a3148a857a549bfc4b
updated: 2026-12-16
external_references: null
---

# Antithesis fit

**Refinement.** Prioritize races between visible completion and remaining side effects: iterator return, ledger re-read, canceled wait, late exit. Make file cuts explicit rather than hoping timing alone produces them. The two Unicode checks are deterministic and cheaper in Hegel; they need no failure injection.

## pi-feedback pass (2026-12-16)

Single-agent pass; no subagents were available.

- **Strong fit:** `feedback-compaction-row-exactly-once`, `feedback-read-during-compaction-complete`, `feedback-compaction-crash-recovers`, `feedback-sync-resolves-once`, `feedback-triage-cleans-workspace`, `feedback-triage-one-run-per-group`, `feedback-call-counts-exactly-once` and `feedback-user-report-links-prior-failures`. Each fails only under a specific interleaving, kill point or clock step, so deterministic tests can't reach them.
- **Unit-test territory, already marked Hegel:** `feedback-compaction-preserves-queue`, `feedback-compaction-keeps-triage-choice`, `feedback-linked-report-not-record`, `feedback-triage-gives-up-after-three`, `feedback-area-reregisters-on-change`, `feedback-triage-evidence-fenced`. These are pure functions of their input. `feedback-footer-latest-wins` is a promise-order property that Hegel with controlled promises covers fully. Running these in Antithesis would spend search budget for nothing. Keep them as workload oracles only where they come free with a strong-fit scenario: `compaction-preserves-queue` and `compaction-keeps-triage-choice` piggyback on the compaction template.
- **Assertion type hard to trigger:** the proposed `feedback-read-retries-exhausted` Sometimes needs five identity changes inside one read. Session-start compactions run at most once a day, so it would almost never fire. Refinement: add a custom fault that loops forced compactions.
- **Value underestimated:** `feedback-compaction-keeps-triage-choice` is deterministic, but it triggers from the automatic daily compaction, which no user controls. It was kept at P1 despite the Hegel fit, then lowered to P2 on 2026-12-17 because it only matters once owner-run triage has judged a group (see coverage balance).

## Assumptions

A quiet interval is available for progress checks only.

## Open Questions

Actual host crash coverage is unverified.
