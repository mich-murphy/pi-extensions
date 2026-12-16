---
sut_path: /Users/michael/dev/pi-extensions
commit: 308812a05721ba8516d3e9a3148a857a549bfc4b
updated: 2026-12-16
external_references: null
---

# Coverage balance

**Bias.** The checkout has many local models but a model of two endpoints does not exercise native relay scheduling. The catalog includes gateway installation replay and uncertainty after a lost reply. The latter is not evidence of end-to-end delivery. Cross-machine transport and real power management remain outside the local checks.

## pi-feedback pass (2026-12-16)

Read against the new `sut-analysis.md` section "pi-feedback since a0f95ca6".

- **Gap, liveness:** all 16 discovered pi-feedback properties were safety. Without a positive witness the triage safety checks can pass vacuously, for example if every run fails at `git fetch` or the gate. Filled by `feedback-triage-cycle-completes` (Sometimes).
- **Gap, security boundary:** the triage model runs with `bash`, `edit` and `write`, and receives text written by models and tools. No property covered the prompt fence or redaction at that boundary. Filled by `feedback-triage-evidence-fenced`.
- **Pass, installed owners (#573):** `fixedIn` is a function of the owner and `ownPackages()`. It is covered by `test/installed-owner.test.ts` › "a group owned by an installed package becomes ready and is fixed upstream". No timing dimension, so no property was added. The `ownerDir` interaction with compaction is in `feedback-compaction-preserves-queue`.
- **Pass, risk areas:** each failure-prone item in the SUT analysis maps to a property: compaction lifting suppression, `ownerDir`, repeated resolves, duplicate lines on disk, overlapping reads, the stale footer note and triage leftovers.
- **Bias, portfolio weight:** pi-feedback now has 20 of 35 properties (it had 2 of 17). The other extensions weren't re-examined in this pass, so the catalog is now weighted toward one package because of the brief's scope, not because of measured risk.
- **Bias, which user path:** 8 of the 18 new properties concern triage and sync. Those are owner-run developer tooling. The recording path runs in every session for every user and has fewer new properties (links, counts, user reports, areas, footer). Whether triage deserves that share is a judgement about who the users are.
- **Resolution (2026-12-17):** the user accepted the recommendation ("yes follow your recommendations"). The three triage-only P1s, `feedback-compaction-keeps-triage-choice`, `feedback-sync-resolves-once` and `feedback-triage-cleans-workspace`, are now P2. Each already has local checks, and the defects they found are fixed in #587 and #590. The recording-path P1s stay. The portfolio bias is left to a separate research pass on pi-peers, pi-claude and pi-retry.
- **Assertion types:** 18 new properties: 17 Always, 1 Sometimes. The evidence files also propose witnesses inside other properties: 7 Sometimes, 2 Reachable and 1 Unreachable. No standalone Reachable property. That is acceptable because the witnesses guide search.

## Assumptions

All nine workspace extensions are relevant, including separately installed search.

## Open Questions

No external incident data for weighting these priorities.
