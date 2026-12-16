# feedback-compaction-preserves-queue

**Source:** `pi-feedback/compact.ts:141-195` (`groupFacts`, `protectedIds`), `compact.ts:208-255` (`decide`, `compactText`), `pi-feedback/queue.ts:242-248` (`ownerDirOf`), `queue.ts:250-291` (`finish`). Found by the data-integrity and wildcard passes.

**Claim under test:** `pi-feedback/README.md:82` says reports, `calls` rows, linked signals and `resolve`/`reopen` rows are always kept, "so the queue's counts don't change". The property checks that claim. It doesn't assume the claim holds.

**Mechanism:** `decide` (`compact.ts:217`) drops a signal when it is older than 30 days, excluded and not in `kept`. `kept` holds the newest excluded record per group after the last resolve, every record before the first resolve, and linked signals (`compact.ts:232-238`). Old error text is shortened (`compact.ts:221`) unless that changes exclusion or the example (`compact.ts:197-204`). `excluded` is expected to change. Every other `Group` field should not.

**Divergence found (offline probe, temporary ledger):** `ownerDirOf` (`queue.ts:242-248`) takes the newest `ownerDir` from `builder.live`, which still contains excluded records. The probe used three rows of one group: a counted row with `ownerDir: /X`, an older excluded row with `ownerDir: /Y`, and a newer excluded row without `ownerDir`. A forced compaction at 2027-01-01 removed the middle row (`kept: 2, removed: 1`). `ownerDir` changed from `/Y` to `/X` and `records` stayed 1. `ownerDir` feeds `queue --json` and the triage evidence `upstreamPackage.installDir` (`pi-feedback/triage-evidence.ts:221-223`).

**Workload:** Generate ledgers with ages either side of 7 and 30 days, excluded and counted signals, `ownerDir`, links from model and user reports, `calls` rows, resolves and reopens. Run `compactLedger(file, later, true)`, read again, and compare `deriveGroups` field by field, leaving out `excluded`.

**Instrumentation:** None exists (see `existing-assertions.md`). A workload-side **Always** (`feedback-compaction-preserves-queue`) is enough, because both projections are visible to the workload. No SUT-side point is needed.

**Existing local check:** `packages/pi-feedback/test/compact.test.ts` › "keeps every counted record, resolution and report, so the queue is unchanged" (one fixed 7-row ledger, `excluded` stripped, no `ownerDir`); "shortens old error text without changing what the queue shows"; "keeps calls rows, linked reports and the old excluded signals they link to". `packages/pi-feedback/test/user-report.test.ts` › "marks the failure's group without adding an occurrence, lists the source, and survives compaction". None of these generates inputs.

**Next local test:** Hegel. The projection is a pure function of ledger bytes and the `now` argument, so it needs no failure injection. Antithesis only adds value when this oracle runs alongside `feedback-compaction-row-exactly-once`.

## Open Questions

- Is `ownerDir` meant to be covered by "the queue's counts don't change"? `(needs human input)`

### Investigation Log

#### Is `ownerDir` part of the compaction promise?

- Examined: `README.md:79-82`, `README.md:107` (describes `ownerDir` as "the newest install directory its records saved"), `queue.ts:242-248`, `compact.ts:171-226`, `triage-evidence.ts:221-223`.
- Found: the README promises unchanged *counts*. `ownerDir` is not a count, but triage uses it as evidence. The selection includes excluded records, which are the ones compaction drops.
- Not found: any statement on whether `ownerDir` should ignore excluded records or survive compaction.
- Conclusion: `(needs human input)`. If `ownerDir` is in scope, the probe shows a violation. If not, leave it out of the comparison and keep it as a known difference.
