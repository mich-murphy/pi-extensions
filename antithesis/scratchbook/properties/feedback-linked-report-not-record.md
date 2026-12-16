# feedback-linked-report-not-record

**Source:** `pi-feedback/queue.ts:132-154` (`addReport`: a linked report goes to `builder.linked` or `builder.users`, not `live`), `queue.ts:250-291` (`records` counts `live` only; `blocked` includes linked reports), `pi-feedback/links.ts:14-43` (`linkIndex`, `linkedGroups`), `feedback.ts:796-804` (a failure joins `runFailures` only after its signal row is written). Found by the protocol-contracts pass.

**Claim under test:** `README.md:109-111`: a linked report "isn't another record: the signal is the occurrence". A linked user report likewise joins the group, "never as another record".

**Invariant:** **Always** (`feedback-linked-report-not-record`). For every ledger and every group, `records` is the same with and without the linked model and user reports. Each linked report appears in the `linkedReports` or `userReports` of every group it links to. A report linking two groups adds a record to neither.

**Timing angle:** Links are resolved when the ledger is read. A report whose linked signal row is unreadable (torn, or missed by an overlapping read) falls back to its own group and counts as a record there. That depends on `feedback-read-during-compaction-complete` and on compaction keeping linked signals (`compact.ts:237`, covered by `feedback-compaction-preserves-queue`). It isn't a separate failure of this rule.

**Instrumentation:** None exists. A workload **Always** on `deriveGroups` output is enough.

**Existing local check:** `packages/pi-feedback/test/links-properties.test.ts` › "linking moves reports into their failure's group without changing signal occurrences". This Hegel test covers model reports only, all signals in one group and one call ID per report, so it never exercises a report linking two groups or a user report. `packages/pi-feedback/test/user-report.test.ts` › "marks the failure's group without adding an occurrence, lists the source, and survives compaction" covers one user report.

**Next local test:** Hegel. Extend the generator with user reports, signals in several groups and reports carrying several `toolCallIds`. Low Antithesis value: the rule is a pure function.

## Local check (2026-12-16)

- Test: `packages/pi-feedback/test/links-properties.test.ts` › "linked report properties" › "linked model and user reports never add to any group's records, sessions or status, and are listed in every group they link to until it is resolved, including a report that links two groups". Signals across two owners and two fingerprints, some excluded, resolves, and model and user reports linking up to three earlier calls of their session.
- Oracle: `deriveGroups` with every linked report present equals `deriveGroups` with them removed, on every field except `linkedReports`, `userReports`, `blocked` and `rank` (the last two can legitimately change through a linked blocked report).
- Result: passes at 1000 cases; reaches a report linking two groups and a report after a resolve.
- Test-bug notes (two inputs Pi can't produce, recorded rather than treated as findings): a report linking a signal written after it, and one session reusing a tool call ID. In both, `deriveGroups` creates a builder for a group with no records, and a `resolve` then reopens it. The generator now links only earlier signals and gives each signal an unused call ID.

## Review round 2 (2026-12-16)

- Review mutation L1 (a report linking two groups joins only the first) survived the count-only oracle. The test now also checks membership: a linked report is in `userReports` (user) or `linkedReports` (model) of every group it links to that wasn't resolved after it, never in the other list, and in no group resolved after it. L1 is now caught.

## Open Questions

None.
