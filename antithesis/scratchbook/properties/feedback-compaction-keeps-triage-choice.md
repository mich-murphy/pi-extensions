# feedback-compaction-keeps-triage-choice

**Source:** `pi-feedback/triage-select.ts:14-28` (`sessionStarts`), `triage-select.ts:47-62` (`isSuppressed`), `pi-feedback/compact.ts:217` (drop of old excluded signals), `pi-feedback/review.ts:4-6` (the footer uses the same selection). Found by the wildcard and data-integrity passes.

**Mechanism:** `isSuppressed` dates each session by the earliest ledger row that names it (any record or `calls` row). A suppressing verdict stays active until a record of the group comes from a session dated after it. Compaction can drop an old excluded signal, and that row may be the only reason a session was dated before the verdict. After the drop, the session is dated from its next row, which is after the verdict, so the suppression lifts.

**Divergence found (offline probe, temporary ledger):** The rows were: session S excluded signal (10-01); session Q excluded signal in the same excluded group (10-02); counted signals from sessions A (10-03) and B (10-04) in group G; a `cannot-reproduce` triage row with outcome `recorded` for G (10-05); and a counted signal of G from session S (10-06). `selectCandidate` returned none before `compactLedger(file, 2027-01-01, true)` and G afterwards. `deriveGroups` was unchanged apart from `excluded`. In the same probe, adding a `calls` row for S on 10-01 kept the suppression. The violation therefore needs a session whose only rows before the verdict are excluded signals. That happens when the session has no `calls` row: ledgers written before call counting (#565), recording turned off for that run, or counts lost to a crash before `agent_end`.

**Workload:** Generate ledgers that include suppressing triage rows (`recorded`, `pr-opened`), sessions whose first row is an old excluded signal, and optional `calls` rows. Compare `selectCandidate(events)` and `selectCandidate(events, group)` for every group before and after a forced compaction.

**Instrumentation:** None exists. Use a workload **Always** (`feedback-compaction-keeps-triage-choice`). Selection is a pure function of the events read.

**Existing local check:** `packages/pi-feedback/test/compact.test.ts` › "keeps triage rows, so verdicts and their suppression survive compaction". It uses two counted signals and a `recorded` verdict with no excluded rows, so it can't reach this path.

**Next local test:** Hegel. The failure is deterministic once the rows exist.

**Why P1:** Compaction runs automatically once a day at session start. A lifted suppression makes the footer show `●` and makes `/feedback triage` run the model again on a group already judged `cannot-reproduce`, `not-ours`, `duplicate` or `upstream`. If the lifted verdict was `pr-opened`, it can open a second pull request.

## Open Questions

- Should session start come from Pi's session identity rather than from the earliest ledger row? See `feedback-suppression-holds-until-later-session`. `(needs human input)`

### Investigation Log

#### Session start source

- Examined: `triage-select.ts:14-28`, `README.md:121` ("A record from a session that started after that verdict"), and the Pi 1.10.0 bundle, where `createSessionId` uses `uuidv7()`.
- Found: the code infers start time from ledger rows only. Pi session IDs are time-ordered UUIDv7, but the ledger `session` field accepts any `Line`.
- Not found: the intended definition of "started".
- Conclusion: `(needs human input)`. This property only requires that compaction doesn't change the answer, whichever definition is chosen.
