# feedback-triage-one-run-per-group

**Source:** `pi-feedback/triage-run.ts:458-478` (`prepare` reads the ledger and selects), `triage-run.ts:449` (the `triage` row is appended only at the end), `triage-run.ts:172-197` (a unique branch per run from `randomUUID`), `pi-feedback/toggle.ts:127-131` and `feedback.ts:550-569` (`/feedback triage` runs the CLI from any session). Found by the concurrency and wildcard passes.

**Mechanism:** Selection is based on the ledger as read in `prepare`. Nothing records that a run has started: no lock file, and no "running" row. Two triage processes started before either appends its `triage` row both pick the same top group. Each creates its own worktree and branch, so they don't collide in git, and each can run the model, the gates and `gh pr create`. That gives two pull requests for one group and two model runs' cost. A run lasts minutes (model up to 30 minutes, gates up to 30), so the window is wide.

**Invariant:** **Always** (`feedback-triage-one-run-per-group`). At most one triage run per group is between selection and its `triage` row at any time. The workload observes this through trace directories and the `gh` log. Always fits because overlapping runs on one group are wrong whenever they happen.

**Antithesis angle:** Two Pi sessions (or a session and a terminal) start `/feedback triage` with arbitrary offsets. The scripted model and fake `gh` keep it offline.

**Instrumentation:** None exists. Workload-observable from the fake `gh` log (two `pr create` calls naming the same group) and trace `run.json` files.

**Existing local check:** none before `a36aca39`; see "Decision and fix" below.

**Next local test:** A local vitest that starts two `runTriage` calls against one ledger can show the overlap deterministically. Antithesis explores the offsets.

## Decision and fix (2026-12-16)

- Decision, quoted from the user's annotation on "Should two triage runs or two `sync` processes at once be supported?": "no". The property is now: a second concurrent run is refused, and it changes nothing.
- Fix (`a36aca39`): `withTriageLock` (`triage-lock.ts:161`) wraps `runTriage` and `syncTriage`, and through the CLI also `/feedback triage`. The lock file is `harness-feedback/triage.lock` next to the ledger, and it holds pid, host, start time and command (`run` or `sync`). It is written whole to a draft file opened with `wx`, then published with `link()`, so no reader sees it half-written. A live holder on this host is refused: `Another triage command is running: pi-feedback triage, pid N, started T…`. The CLI prints this on stderr and exits 1 (`triage-cli.ts:107`), and `/feedback triage` shows a non-zero exit as a warning. A holder whose pid has ended is taken over through an exclusive claim file named after that holder, so only one taker removes it. A holder on another host, or a lock that can't be read, is refused and left in place. The lock is released in `finally` only if it still holds this process's text.
- Failing before, passing after:
  - `packages/pi-feedback/test/triage-e2e.test.ts` › "triage pipeline, offline" › "a second run or sync while one holds the lock is refused and changes nothing". A waiting child run holds the lock. A second `runTriage` and a `syncTriage` both reject with the holder's pid and start time, and the ledger bytes, worktrees, branches, temp dirs and `gh` log are unchanged. Before the change the second run resolved and recorded a verdict.
  - Same file › "a lock left by a dead process is taken over and released". Before the change there was no takeover message.
  - `packages/pi-feedback/test/triage-cli.test.ts` › "refuses a run or sync while another live triage command holds the lock" (exit 1, message on stderr, lock untouched). Before the CLI caught the refusal, it rejected instead of returning 1.
- Lock unit tests: `packages/pi-feedback/test/triage-lock.test.ts` › "triage lock" › "two takers of a dead process's lock: one wins, the other is refused", "a lock held on another host is refused and left in place", "a lock that can't be read is refused and left in place", "the lock is released when the body throws".

## Open Questions

- ~~Is running two triages at once supported, or is it a documented user error?~~ Answered: "no". Concurrent runs are refused (`a36aca39`).

### Investigation Log

#### Is concurrent triage supported?

- Examined: `README.md:117-134`, `triage-run.ts`, `triage-cli.ts`, `toggle.ts:120-154`.
- Found: no lock, and no statement either way. The README describes one run at a time.
- Not found: any guard or warning.
- Conclusion: answered, "no". The guard now exists, and the property checks that a concurrent run is refused.
