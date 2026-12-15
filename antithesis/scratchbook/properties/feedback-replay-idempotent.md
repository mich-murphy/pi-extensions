
# feedback-replay-idempotent

**Source:** `pi-feedback/queue.ts:canonical, apply, deriveGroups`.

Keep event IDs and original timestamps intact; conflicting payloads sharing an ID are not copies. Include equal-time distinct events and compare counted sessions and rank, not only group count.

**Workload:** Replay copied records around a resolution and a recurrence. At the observation point, compare complete group values for the original and merged histories.

**Local check:** `packages/pi-feedback/test/queue-properties.test.ts` (existing). No SDK instrumentation found. Proposed **Always** at the workload observer; use `feedback-replay-idempotent` as the message and keep variable inputs in details.
