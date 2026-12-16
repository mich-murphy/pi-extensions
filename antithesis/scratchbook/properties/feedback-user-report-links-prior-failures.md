# feedback-user-report-links-prior-failures

**Source:** `pi-feedback/feedback.ts:539-549` (`/feedback <reason>` queues `recordUser`), `feedback.ts:729-759` (`recordUser` reads `runFailures` when it runs), `feedback.ts:771-808` (`recordFailure` pushes to `runFailures` only after `appendEvent` resolves, at 796-804), `feedback.ts:621-624` (`before_agent_start` clears `runFailures`), `feedback.ts:814-833`. Found by the concurrency pass.

**Claim under test:** `README.md:17`: a user report gets "the IDs of every failed tool call in the current agent run… Extension commands run straight away even while the agent is streaming, so a report typed mid-run links the failures so far."

**Mechanism:** A failure becomes linkable only after its signal row is written. Pi docs say extension commands run immediately while the agent streams. A `/feedback <reason>` typed while a failed call's `tool_execution_end` handler is still awaiting `appendEvent` misses that call. Separately, a `before_agent_start` that arrives while `recordUser` waits behind `reportQueue` clears `runFailures`, and the report then links nothing. For model reports the README says "Only signals that were written count", so a missed in-flight signal fits that wording. For user reports the README says "every failed tool call".

**Invariant:** **Always** (`feedback-user-report-links-prior-failures`). Every failed, written, non-suppressed call whose `tool_execution_end` was delivered before the command, in the same run and session, appears in the user report's `toolCallIds`, and no call from a later or earlier run does. Always fits because a missing or foreign link is wrong in every report.

**Antithesis angle:** Thread pausing and slow ledger writes between `tool_execution_end` and the append resolving. The command is delivered in that window, or just before the next prompt's `before_agent_start`.

**Instrumentation:** None exists. Workload-observable in the ledger, given the event schedule.

**Existing local check:** `packages/pi-feedback/test/user-report.test.ts` › "records the reason with every failure of the run, whatever the tool, and says which groups it joined" and "keeps the last run's failures after agent_end and drops them at the next before_agent_start" (both sequential, with each append awaited). `packages/pi-feedback/test/user-report-properties.test.ts` › "any reason other than on or off writes exactly one user row, linked to the run's failures, and never changes the setting" (one failure, awaited).

**Next local test:** Hegel with a fake Pi that delays appends and delivers the command at a drawn point. Antithesis adds real scheduling.

## Local check (2026-12-16)

- Test: `packages/pi-feedback/test/user-report-properties.test.ts` › "`/feedback <reason>`" › "links every failure of the current run whose signal was written before the report, and none from an earlier run or another session, even with appends in flight". Failing tool ends may be left in flight while the command runs; Pi itself awaits each `tool_execution_end` handler before the next agent event, so the command is the only realistic overlap.
- Oracle: every failure of the current run whose append had settled before the command is linked; nothing outside the current run is linked; no ID repeats. An in-flight failure may be linked or not, pending the open question. At the end every failure has exactly one signal row.
- Result: passes at 500 cases, and the "in flight at the report" case is reached.
- Test-bug note: an earlier draft compared signal order with the order the failures started. Appends in flight can finish out of order and nothing promises an order, so the check compares sets.

## Review round 2 (2026-12-16)

- One extension instance can hold several sessions in turn, so the property now switches session (`/new`) between steps and asserts no linked ID belongs to another session (review mutation U4 is now caught), and that the user-row count equals the reports so far after each report. Mutation U3 (duplicate IDs) is equivalent: `withRecordableLinks` in `ledger.ts` removes repeats before writing.

## Open Questions

- Should a user report link a failure whose signal write was still in flight when the command arrived? `(needs human input)`

### Investigation Log

#### In-flight failures

- Examined: `README.md:17`, `README.md:29` (model reports: "Only signals that were written count"), `feedback.ts:729-808`, and the Pi `extensions.md` command-dispatch section (commands are checked first and run their handler; the docs say nothing about waiting for pending `tool_execution_end` handlers).
- Found: the two README passages differ, and the code applies the written-only rule to both kinds of report.
- Not found: which rule is intended for user reports.
- Conclusion: `(needs human input)`. If written-only is intended, narrow the invariant to written signals and keep the run-boundary half.
