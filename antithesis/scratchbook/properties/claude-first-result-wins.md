
# claude-first-result-wins

**Source:** `pi-claude/sdk/runner.ts:querySteps, abortOnClose`.

Hold caller cancellation and captured errors absent: `settle` gives them separate precedence. The architecture document defines the first-result boundary. Instrument producer next and return, record whether the internal signal was aborted at close, and put a distinguishable event after the result. No promise of EOF before cleanup settles.

**Workload:** Delay or reject iterator return after success or a typed failure. Release the gate before requiring completion. At the observation point, compare every observed outcome, close count and consumed prefix with the synthetic producer.

**Local check:** `packages/pi-claude/test/provider-boundary.test.ts` (new). No SDK instrumentation found. Proposed **Always** at the workload observer; use `claude-first-result-wins` as the message and keep variable inputs in details.
