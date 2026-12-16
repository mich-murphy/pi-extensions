# feedback-triage-gives-up-after-three

**Source:** `pi-feedback/triage-verdict.ts:7` (`MAX_INVALID_VERDICTS = 3`), `pi-feedback/triage-stream.ts:69-95` (`verdictOf`, `gaveUp`, `foldEvent`), `pi-feedback/triage-run.ts:229-268` (`runModel`: `controller.abort()` once `gaveUp`), `triage-run.ts:350-358` (`applyVerdict` returns `invalid-verdict` without a verdict), `pi-feedback/triage-tool.ts:62-120` (`fitVerdict`, `verdictResult`). Found by the protocol-contracts pass.

**Claim under test:** `README.md:125`: "`triage_verdict` checks the verdict against a schema and returns any error to the model. After three invalid calls the run ends."

**Mechanism:** The run folds the child's JSON event stream. A `tool_execution_end` for `triage_verdict` counts as invalid when `isError` is true or its details don't decode to a verdict. Once three are counted, `foldEvent` ignores everything after (`triage-stream.ts:84`) and `runModel` aborts the child, which sends SIGTERM. The first valid verdict freezes the state in the same way. `fitVerdict` runs only in the tool. The fold re-decodes the schema but not the owner rules, so it relies on the tool reporting `isError` for an owner-rule failure, which it does (`triage-tool.ts:93-99`).

**Invariant:** **Always** (`feedback-triage-gives-up-after-three`). For every event stream, the folded state has a verdict only if a valid `triage_verdict` result came before the third invalid one. A run with three invalid calls first writes a `triage` row with `outcome: "invalid-verdict"`, no `verdict`, no `upstream.md` and no `gh` call. Always fits because accepting a late verdict is wrong in every run.

**Timing angle:** The abort races the child. A fourth tool call may still run inside the worktree after the fold gives up (for example an `edit`), but the fold ignores it and `closeWorkspace` discards the worktree. A chunk boundary inside a line is handled by `pending` (`triage-run.ts:255-263`). This is mostly deterministic, so the Antithesis value is low.

**Instrumentation:** None exists. Workload-observable from the `triage` row and the trace.

**Existing local check:** `packages/pi-feedback/test/triage.test.ts` › "stream fold" › "gives up after three invalid calls and ignores a later valid one" (one fixed stream) and "sums usage and keeps the first valid verdict". `packages/pi-feedback/test/triage-e2e.test.ts` › "three invalid verdicts end the run with no verdict" and "upstream is invalid for a group this repository owns". No generated streams.

**Next local test:** Hegel on `foldEvent`. Generate interleavings of `message_end`, valid and invalid `triage_verdict` ends, unrelated tool ends, junk lines and lines split at arbitrary byte offsets, and compare against a reference fold.

## Local check (2026-12-16)

- Test: `packages/pi-feedback/test/triage-properties.test.ts` › "triage properties" › "the stream fold keeps the first valid verdict, sums usage, and accepts nothing after three invalid verdicts". Lines are assistant and user `message_end`, valid verdicts, error results, schema-invalid verdicts, other tools' ends, junk and lines cut at a drawn offset. After every line `foldEvent`'s state equals a reference fold.
- Result: passes at 2000 cases; reaches a late valid verdict ignored after three invalid ones and usage ignored after the stop.

## Review round 2 (2026-12-16)

- Each usage field is now drawn on its own (review mutation T11, a constant `cacheRead`, is caught), and an error result carrying a valid-looking verdict must count as invalid (T9, ignoring `isError`, is caught).

## Open Questions

None.
