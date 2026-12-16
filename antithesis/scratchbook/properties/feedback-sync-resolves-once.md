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

## Open Questions

None.
