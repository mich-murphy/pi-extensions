# feedback-linked-report-not-record

**Source:** `pi-feedback/queue.ts:132-154` (`addReport`: a linked report goes to `builder.linked` or `builder.users`, not `live`), `queue.ts:250-291` (`records` counts `live` only; `blocked` includes linked reports), `pi-feedback/links.ts:14-43` (`linkIndex`, `linkedGroups`), `feedback.ts:796-804` (a failure joins `runFailures` only after its signal row is written). Found by the protocol-contracts pass.

**Claim under test:** `README.md:109-111`: a linked report "isn't another record: the signal is the occurrence". A linked user report likewise joins the group, "never as another record".

**Invariant:** **Always** (`feedback-linked-report-not-record`). For every ledger and every group, `records` is the same with and without the linked model and user reports. Each linked report appears in the `linkedReports` or `userReports` of every group it links to. A report linking two groups adds a record to neither.

**Timing angle:** Links are resolved when the ledger is read. A report whose linked signal row is unreadable (torn, or missed by an overlapping read) falls back to its own group and counts as a record there. That depends on `feedback-read-during-compaction-complete` and on compaction keeping linked signals (`compact.ts:237`, covered by `feedback-compaction-preserves-queue`). It isn't a separate failure of this rule.

**Instrumentation:** None exists. A workload **Always** on `deriveGroups` output is enough.

**Existing local check:** `packages/pi-feedback/test/links-properties.test.ts` › "linking moves reports into their failure's group without changing signal occurrences". This Hegel test covers model reports only, all signals in one group and one call ID per report, so it never exercises a report linking two groups or a user report. `packages/pi-feedback/test/user-report.test.ts` › "marks the failure's group without adding an occurrence, lists the source, and survives compaction" covers one user report.

**Next local test:** Hegel. Extend the generator with user reports, signals in several groups and reports carrying several `toolCallIds`. Low Antithesis value: the rule is a pure function.

## Open Questions

None.
