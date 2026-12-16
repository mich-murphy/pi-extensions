---
sut_path: /Users/michael/dev/pi-extensions
commit: 308812a05721ba8516d3e9a3148a857a549bfc4b
updated: 2026-12-16
external_references: null
---

# Observation gaps

**Gap.** A sticky header may match the first visible turn even when the rows below skip or repeat text. Use fixture line numbers, not header recognition, as a second oracle. Similarly, serializing a string may hide a broken surrogate; inspect text before transport.

## pi-feedback pass (2026-12-16)

Built on the other three lenses.

- **Clocks as a hidden protocol.** Four mechanisms order events by wall-clock `at` strings from different processes: sync's "resolve after the row", the suppression's "session started after", compaction ages, and `stagedAt`. The catalog covers each locally (`sync-resolves-once`, `suppression-holds-until-later-session`, `compaction-crash-recovers`). No single property states that the ledger's semantics survive a clock step. A per-property approach was kept; flagged in case the owner prefers an ordering field over timestamps.
- **The ledger has no notion of in-progress work.** Triage runs, syncs and compactions all act on a read and append later. Three properties (`one-run-per-group`, `sync-resolves-once`, the compaction race) are instances of this one missing concept. That is a design observation, not a new property.
- **Fix for one, regression for another.** An extra `resolve` from `sync-resolves-once` erases a reopen. The selection then calls a later recurrence `regressed` relative to the wrong resolve. `feedback-triage-cycle-completes` exercises this chain end to end, and is the property that would show the interaction.
- **Unverified lead:** `packages.ts:8-12` lists `pi-*` siblings of the installed extension directory. If this package is installed from npm rather than from the checkout, the siblings in `node_modules` may differ from "this repository", which would change `fixedIn`. Not investigated in this pass, and not made a property.

## Assumptions

The scroll fixture uses distinct ordered reply markers and a hidden scrollbar.

## Open Questions

No conclusion about arbitrary third-party renderers.
