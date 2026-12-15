
# retry-resumes-when-idle

**Source:** `pi-retry/retry.ts:registerRetry, resume`.

Capture marker type and triggerTurn at the send boundary. Require a quiet window through the next check. A witness is not universal progress; the local model additionally checks subsequent ticks for duplicates.

**Workload:** Hold busy until due, settle, then allow an idle check before expiry without cancellation. At the observation point, witness a busy due tick followed by exactly one trigger with its timer cleared.

**Local check:** `packages/pi-retry/test/retry-lifecycle-properties.test.ts` (existing). No SDK instrumentation found. Proposed **Sometimes** at the workload observer; use `retry-resumes-when-idle` as the message and keep variable inputs in details.
