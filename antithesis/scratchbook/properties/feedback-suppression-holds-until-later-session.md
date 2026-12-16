# feedback-suppression-holds-until-later-session

**Source:** `pi-feedback/triage-select.ts:8` (`SUPPRESSING = recorded, pr-opened`), `triage-select.ts:14-28` (`sessionStarts`), `:30-45` (`lastSuppressing`), `:47-62` (`isSuppressed`), `:64-76` (`selectCandidate`), `pi-feedback/triage-run.ts:350-366` (which verdicts produce `recorded`), `pi-feedback/calls.ts:65-70` (calls rows are written at `agent_end` and shutdown). Found by the protocol-contracts and lifecycle passes.

**Claim under test:** `README.md:121`: triage "skips a group with an active verdict: `not-ours`, `duplicate`, `cannot-reproduce`, `upstream`, or an opened pull request. A record from a session that started after that verdict makes the group eligible again."

**Mechanism:** The decisions `not-ours`, `duplicate`, `cannot-reproduce` and `upstream` all produce the outcome `recorded` (outside `--dry-run`), and `fix` produces `pr-opened` when it succeeds. `gates-failed`, `invalid-verdict` and `dry-run` don't suppress. "Started" means the earliest `at` of any record or `calls` row naming that session. A session that started before the verdict but wrote its first row after it is therefore treated as starting later. That happens when its first agent run is still going at the time of the verdict: a failed call writes a signal at once, but the `calls` row waits for `agent_end`. It also happens when recording was off until then.

**Divergence from the README wording (code reading, not probed):** session S starts at 10:00 and its first run is long. Triage records `cannot-reproduce` at 10:05. S's first failure of the group is written at 10:10. `sessionStarts(S) = 10:10 > 10:05`, so the suppression lifts, although S started before the verdict. Whether that matters depends on whether "started" means Pi's session creation (Pi 1.10.0 session IDs are UUIDv7, which encodes creation time) or the session's first ledger row.

**Invariant:** **Always** (`feedback-suppression-holds-until-later-session`). For every ledger, `selectCandidate` never returns a group whose latest suppressing `triage` row has no record from a session that started later. The workload supplies the true start time of each session, since it drives the fake Pi. Always fits because a lifted suppression is wrong at every evaluation.

**Antithesis angle:** The workload starts session S, holds its first run open (a slow tool), runs triage from a second session, then lets S fail. Interleavings of `agent_end`, the triage row and S's failure decide the outcome. Clock jitter also matters: `lastSuppressing` and `sessionStarts` compare wall-clock strings from different processes.

**Instrumentation:** None exists. Workload-observable.

**Existing local check:** `packages/pi-feedback/test/triage.test.ts` › "selectCandidate" › "a recorded verdict suppresses until a session that starts after it records the group", "a failed or invalid run doesn't suppress the group", and the Hegel test "never returns a group that isn't ready or has an active verdict" (its oracle `recordedSince` also dates sessions by their first signal, so it shares the code's definition). `packages/pi-feedback/test/triage-e2e.test.ts` › "not-ours is recorded and keeps the group out until a later session records it" and "cannot-reproduce is recorded, keeps the group out until it recurs, and a question is invalid".

**Next local test:** Hegel once "started" is defined. Generate sessions with an independent start time and a delayed first row. Antithesis adds the cross-process timing and the clock.

## Local check (2026-12-16)

- Test: `packages/pi-feedback/test/triage-properties.test.ts` › "triage properties" › "under the current definition of started (a session's first ledger row), a suppressing verdict holds until a record of the group comes from a session that started after it". The generator places each session's first row (a `calls` row, a counted or excluded record, or a record of another group) at a drawn start time, and the oracle uses that time, not `sessionStarts`.
- Result: passes at 2000 cases. It checks only the current definition; the test name says so. It will need rewriting once "started" is decided.

## Decision and fix (2026-12-16)

- Decision, quoted from the user's annotation on when a session "started": "session creation".
- Fix (`872655ff`): `sessionStarts` (`triage-select.ts:31`) takes the Unix-ms time in a UUIDv7 session ID (`sessionCreatedAt`, `triage-select.ts:19`: version nibble 7, RFC variant, a date before year 10000). Any other ID falls back to the session's earliest record or `calls` row, as before, because `ledger.ts` accepts any non-empty `session` and `--session-id` allows custom IDs. Pi creates IDs with `uuidv7()` (`@earendil-works/pi-coding-agent/dist/core/session-manager.js:12-13`, used at `:717`, `:1279`, `:1432`). All 1,098 session IDs in the real ledger are UUIDv7. The README's triage step 1 now says what "started" means.
- Failing before: `packages/pi-feedback/test/triage.test.ts` › "selectCandidate" › "a session dates from the time in its UUIDv7 ID, not its first ledger row" (`expected { group: …, why: 'ready' } to be undefined`), and the renamed Hegel property below. Both were run against the pre-change `triage-select.ts`.
- Passing after: both, plus "an ID that isn't a UUIDv7 dates its session from its first ledger row" (a v4 ID and a v7-shaped ID with the wrong variant).
- Hegel property: `packages/pi-feedback/test/triage-properties.test.ts` › "triage properties" › "a suppressing verdict holds until a record of the group comes from a session created after it: a UUIDv7 ID's time, or else the session's first ledger row" (2000 cases). It replaces "under the current definition of started…". Each session gets a drawn creation time and a first-row delay of 0 to 10 ms. Some sessions get a UUIDv7 ID encoding the creation time, and the oracle dates them from it. Others get a plain ID, and the oracle dates them from the first row. New reach labels: "held while a UUIDv7 session created before the verdict first records after it" and "lifted by a UUIDv7 session created after the verdict".
- Real ledger (a copy, 5,638 rows, 1,099 sessions, 1 ready group): all 1,099 session starts move earlier, by up to 721,256,253 ms (about 8.3 days). No group's selectability changes, and the top group stays `b1a2bbace2f0`.

## Open Questions

- ~~Does "a session that started after that verdict" mean Pi's session creation time or the session's first ledger row?~~ Answered: "session creation". Fixed in `872655ff`.

### Investigation Log

#### Definition of "started"

- Examined: `triage-select.ts:14-62`, `README.md:121`, `test/triage.test.ts:81-110` (the Hegel oracle uses the first signal), `calls.ts:65-70`, the Pi 1.10.0 bundle (`createSessionId` returns `uuidv7()`), and `ledger.ts:68` (the `session` field accepts any non-empty line, so IDs from older ledgers or other hosts can't be relied on to be UUIDv7).
- Found: the code and the test oracle agree on "first ledger row". The README wording suggests the session's real start.
- Not found: a statement of intent.
- Conclusion: answered by the user, "session creation". A UUIDv7 ID's time is used, and the first ledger row only for other IDs.
