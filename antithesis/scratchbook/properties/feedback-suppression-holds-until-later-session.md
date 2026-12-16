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

## Open Questions

- Does "a session that started after that verdict" mean Pi's session creation time or the session's first ledger row? `(needs human input)`

### Investigation Log

#### Definition of "started"

- Examined: `triage-select.ts:14-62`, `README.md:121`, `test/triage.test.ts:81-110` (the Hegel oracle uses the first signal), `calls.ts:65-70`, the Pi 1.10.0 bundle (`createSessionId` returns `uuidv7()`), and `ledger.ts:68` (the `session` field accepts any non-empty line, so IDs from older ledgers or other hosts can't be relied on to be UUIDv7).
- Found: the code and the test oracle agree on "first ledger row". The README wording suggests the session's real start.
- Not found: a statement of intent.
- Conclusion: `(needs human input)`. If "first ledger row" is intended, the property holds by construction and only the compaction interaction remains (`feedback-compaction-keeps-triage-choice`).
