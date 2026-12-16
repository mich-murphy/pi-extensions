# feedback-sync-resolves-once

**Source:** `pi-feedback/triage-sync.ts:15-31` (`isOpened`, `awaitingMerge`), `triage-sync.ts:33-72` (`syncTriage`), `pi-feedback/queue.ts:156-165` (`resolveGroup`), `queue.ts:217-232` (`rates`). Found by the protocol-contracts, idempotency and concurrency passes. This covers the parent's candidate "`resolve` written only after the PR is merged" and extends it.

**Claim under test:** `README.md:134`: "`triage sync` asks `gh` about each opened pull request and appends a `resolve` naming the merge commit and the verdict's layer once it has merged. Nothing else writes `resolve` for a triage."

**Two parts:**

1. **Only after merge.** `syncTriage` appends only when `gh` exits 0, the JSON decodes, `state === "MERGED"` and `mergeCommit.oid` is present (`triage-sync.ts:51`). The code checks this condition correctly. The remaining risk is a `gh` reply that is truncated or slow, which the workload can model with a fake `gh`.
2. **Once per merged pull request.** `awaitingMerge` treats a `pr-opened` row as settled only when a `resolve` for its group has an `at` later than the row's `at` (`triage-sync.ts:25-28`). Nothing holds a lock between that check and `appendEvent` (`triage-sync.ts:58`), and the order depends on wall-clock timestamps.

**Divergences found (offline probes, temporary ledgers, fake `gh` on `PATH`):**

- Two `syncTriage` calls run concurrently against one `pr-opened` row: both returned 1, and the ledger held 2 `resolve` rows.
- A `pr-opened` row stamped `2999-01-01` (a clock that was later stepped back): 3 sequential syncs returned `[1, 1, 1]` and wrote 3 `resolve` rows.
- Effect on the queue: after the second `resolve`, `rateBeforeResolve` went from `{calls: 8, records: 2, rate: 0.25}` to `{calls: 0, records: 0, rate: null}`, because `priorResolve` becomes the first resolve (`queue.ts:159`).
- Effect on a recurrence: with the future-stamped row, a group that reopened after the merge (`reopened`, `records: 1`) returned to `resolved`, `records: 0` on the next sync, which hid a real regression.

**Invariant:** **Always** (`feedback-sync-resolves-once`). After any interleaving of syncs, the ledger holds at most one `resolve` per `pr-opened` row, every such `resolve` names the merge commit the fake `gh` reported as `MERGED`, and no `resolve` exists for a pull request that `gh` never reported as merged. Always fits because a second or premature resolve is wrong whenever it appears.

**Antithesis angle:** Two `pi-feedback triage sync` processes (for example from two terminals or a cron job and a person) run with `gh` latency in the window between `readLedger` and `appendEvent`. Clock jitter moves the system clock backward between the triage row and the sync. Custom fault: the fake `gh` flips between `OPEN`, `MERGED` and a non-zero exit.

**Without clock faults (refined after evaluation):** `syncTriage` takes no clock argument, and clock jitter is often disabled per tenant. The workload can still exercise the skew branch by seeding a `pr-opened` row stamped in the future, as the probe did.

**Instrumentation:** None exists. Workload-observable. An optional SUT-side **Unreachable** at `triage-sync.ts:58` (`feedback-sync-resolve-already-present`: a `resolve` for the group with `commit === mergeCommit` already exists) would mark the duplicate at the moment it is written. It is missing.

**Existing local check:** `packages/pi-feedback/test/triage-e2e.test.ts` › "a fix that passes the gate is pushed, opened as a PR, and resolved once merged" runs sync three times in sequence (OPEN → 0, MERGED → 1, again → 0) with real timestamps. `packages/pi-feedback/test/triage-cli.test.ts` › "sync with no opened pull requests resolves nothing". Neither covers concurrent syncs or clock skew.

**Next local test:** Antithesis for concurrency and clock jitter. A local vitest with a future-stamped row and a fake `gh` reproduces the clock case deterministically (the probe did).

## Local check (2026-12-16)

- Tests: `packages/pi-feedback/test/triage-sync.test.ts` › "triage sync" › "resolves a future-dated pull request row once, so a later recurrence stays reopened", "two syncs run together in one process write one resolve", "a resolve already naming the merge commit counts as resolved, whenever it was written". A fake `gh` on `PATH` reports `MERGED`.
- Failing before: on `072dd237` the second sync of the future-dated row returned 1 (`expected 1 to be +0`), the two concurrent syncs returned `[1, 1]`, and a sync with a matching `resolve` already present returned 1.
- Fix (`aa845b16`): a `pr-opened` row is skipped when a `resolve` for its group already names the merge commit `gh` reports, whatever the timestamps. Syncs of one ledger in one process run one at a time.
- Passing after: all three pass, as do the existing `triage-cli.test.ts` and `triage-e2e.test.ts` sync checks.
- Left open at the time: two `triage sync` processes at once could still both read the ledger before either appends. Closed by the lock (see below).

## Review round 2 (2026-12-16)

- Review mutation S3 (dedupe by group, ignoring the commit) survived every test. "a recurrence fixed by a second pull request resolves again with the new merge commit" now catches it. S4 (resolve any PR that isn't closed) is caught by "%s resolves nothing" for an open or closed PR with a merge commit, a merged PR without one, `gh` exiting 1 with merged JSON, and truncated JSON. The concurrent test's name now says it covers one process.

## Cross-process syncs refused (2026-12-16)

- Decision, quoted from the user's annotation on "Should two triage runs or two `sync` processes at once be supported?": "no".
- Fix (`a36aca39`): `syncTriage` (`triage-sync.ts:92`) runs under the triage lock shared with `triage` runs (see `feedback-triage-one-run-per-group`). A second sync, in another process or the same one, is refused instead of queued, and `pi-feedback triage sync` exits 1 with the holder's pid and start time.
- The in-process `syncing` map was removed. It queued a second sync behind the first in one process, but the lock already refuses that second sync, so the map would never queue anything.
- Tests: `packages/pi-feedback/test/triage-sync.test.ts` › "triage sync" › "a second sync while one runs in the same process is refused, and one resolve is written". It replaces "two syncs run together in one process write one resolve". `packages/pi-feedback/test/triage-e2e.test.ts` › "a second run or sync while one holds the lock is refused and changes nothing" covers a sync refused while a run in another process holds the lock. `packages/pi-feedback/test/triage-cli.test.ts` › "refuses a run or sync while another live triage command holds the lock".

## Open Questions

None. Two `triage sync` processes at once aren't supported ("no"), and the lock refuses the second.
