# feedback-compaction-keeps-triage-choice

**Source:** `pi-feedback/triage-select.ts:14-28` (`sessionStarts`), `triage-select.ts:47-62` (`isSuppressed`), `pi-feedback/compact.ts:217` (drop of old excluded signals), `pi-feedback/review.ts:4-6` (the footer uses the same selection). Found by the wildcard and data-integrity passes.

**Mechanism:** `isSuppressed` dates each session by the earliest ledger row that names it (any record or `calls` row). A suppressing verdict stays active until a record of the group comes from a session dated after it. Compaction can drop an old excluded signal, and that row may be the only reason a session was dated before the verdict. After the drop, the session is dated from its next row, which is after the verdict, so the suppression lifts.

**Divergence found (offline probe, temporary ledger):** The rows were: session S excluded signal (10-01); session Q excluded signal in the same excluded group (10-02); counted signals from sessions A (10-03) and B (10-04) in group G; a `cannot-reproduce` triage row with outcome `recorded` for G (10-05); and a counted signal of G from session S (10-06). `selectCandidate` returned none before `compactLedger(file, 2027-01-01, true)` and G afterwards. `deriveGroups` was unchanged apart from `excluded`. In the same probe, adding a `calls` row for S on 10-01 kept the suppression. The violation therefore needs a session whose only rows before the verdict are excluded signals. That happens when the session has no `calls` row: ledgers written before call counting (#565), recording turned off for that run, or counts lost to a crash before `agent_end`.

**Workload:** Generate ledgers that include suppressing triage rows (`recorded`, `pr-opened`), sessions whose first row is an old excluded signal, and optional `calls` rows. Compare `selectCandidate(events)` and `selectCandidate(events, group)` for every group before and after a forced compaction.

**Instrumentation:** None exists. Use a workload **Always** (`feedback-compaction-keeps-triage-choice`). Selection is a pure function of the events read.

**Existing local check:** `packages/pi-feedback/test/compact.test.ts` › "keeps triage rows, so verdicts and their suppression survive compaction". It uses two counted signals and a `recorded` verdict with no excluded rows, so it can't reach this path.

**Next local test:** Hegel. The failure is deterministic once the rows exist.

**Why P2 (P1 until 2026-12-17):** The harm needs a group that owner-run triage has already judged, so it was lowered with the other triage-only properties; the user said "yes follow your recommendations". Compaction runs automatically once a day at session start. A lifted suppression makes the footer show `●` and makes `/feedback triage` run the model again on a group already judged `cannot-reproduce`, `not-ours`, `duplicate` or `upstream`. If the lifted verdict was `pr-opened`, it can open a second pull request.

## Local check (2026-12-16)

- Test: `packages/pi-feedback/test/compact-properties.test.ts` › "ledger compaction properties" › "never changes which group triage picks, or whether a group is suppressed, before or after later rows". It compares `selectCandidate` for the whole ledger and for each group, before and after `compactLedger(file, 2027-01-01, true)`, with up to five rows appended after compaction.
- Failing before: Run against the `072dd237` source with the `c5a108b7` tests (seed 12345). Shrunk counterexample: one group, an excluded signal from session `a` 31 days old, a newer excluded one, counted rows from `b` and `a` 32 days old, a `recorded` verdict 32 days old, then for a new session `e` a `calls` row and an excluded signal, both 31 days old. Before compaction triage picked the group (`{ id: '6633a7a59da2', why: 'ready' }`); after it, the group was suppressed (`null`). This is the opposite direction from the research probe: compaction dropped the only record that had lifted the suppression. Earlier drafts of the same property also reproduced the probe's direction (a dropped first row lifting the suppression).
- Second mechanism, found by the property: an old excluded record can be the group's only record from a session that started after the verdict, while its session's first row is a `calls` row. Dropping it also lifts the suppression. A deterministic probe confirmed it.
- Fix (`aa845b16`): compaction keeps each session's first row (record or `calls`) and, in each group, the excluded record from the session that started last, using `sessionStarts` from `triage-select.ts`. Both rules hold whichever meaning of "started" is chosen later, because they keep every row that `sessionStarts` reads. Disabling either rule makes the property fail again (checked by mutation).
- Cost: an old excluded signal that is its session's only row is now kept. `compact.test.ts` › "drops old excluded signals but keeps the newest one in each group" was changed to give that session an earlier counted row, and "keeps an old excluded signal that is its session's first row" was added. The README retention list says so.
- Passing after: 500 cases at the default seed and 2000 with `HEGEL_TEST_CASES=2000`.

## Review round 2 (2026-12-16)

- A fresh-context review found three compaction rules a 500-case run didn't reach: the keep before the first resolve (C4), shortening only when meaning is unchanged (C5), and keeping linked signals (C6). The generator now plants a resolve that follows only an old excluded row and a report linking an old excluded signal whose session starts with a `calls` row, draws report links from earlier signals, and adds long errors whose exclusion or example sits in the part shortening cuts (a webfetch `Request failed (404 Not Found)` mid-text, an unattributed bash exit line mid-text, and over 600 leading spaces). All six compaction mutations, C1 to C6, now fail this test or the queue test at the shipped settings (seed 12345, 500 cases).
- `packages/pi-feedback/test/compact.test.ts` › "keeps calls rows, linked reports and the old excluded signals they link to" no longer tested the linked rule once session-first rows were kept, because the linked signal was its session's first row. Its session now starts with the `calls` row. "drops an excluded signal only once it is more than 30 days old" pins the boundary (mutation C7).

## Session start from creation (2026-12-16)

- Decision, quoted from the user's annotation: "session creation". See `feedback-suppression-holds-until-later-session`.
- Change (`872655ff`): a UUIDv7 session's start comes from its ID, so no ledger row decides it, and compaction can't move it. `sessionFirstIds` (`compact.ts:205`) now keeps the first row only of sessions whose ID isn't a UUIDv7, because the fallback still dates those from their first row. `latestStartIds` (`compact.ts:220`) is unchanged. It still keeps each group's excluded record from the session that started last, now ordered by creation for UUIDv7 IDs. Without it, dropping that record could still lift a suppression. The README retention list says "the first row of each session whose ID isn't a UUIDv7".
- Property change: `packages/pi-feedback/test/compact-properties.test.ts` draws one of its four sessions with a UUIDv7 ID, and can give the planted new later session a UUIDv7 ID created at its first row. New reach label in "never changes which group triage picks, or whether a group is suppressed, before or after later rows": "dropped old excluded row started a UUIDv7 session". That label shows compaction now drops such a row, and the choice is still unchanged. Both compaction properties pass at the default 500 cases.

## Open Questions

- ~~Should session start come from Pi's session identity rather than from the earliest ledger row?~~ Answered: "session creation". Done in `872655ff`.

### Investigation Log

#### Session start source

- Examined: `triage-select.ts:14-28`, `README.md:121` ("A record from a session that started after that verdict"), and the Pi 1.10.0 bundle, where `createSessionId` uses `uuidv7()`.
- Found: the code infers start time from ledger rows only. Pi session IDs are time-ordered UUIDv7, but the ledger `session` field accepts any `Line`.
- Not found: the intended definition of "started".
- Conclusion: answered, "session creation". The property is unchanged; only the rows compaction must keep changed.
