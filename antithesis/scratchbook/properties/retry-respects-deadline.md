
# retry-respects-deadline

**Source:** `pi-retry/retry.ts:transientWaitPlan, resume`.

Use the injected now function and the configured delays. Include positive equality at expiry; provider reset timestamps are a separate contract. No monotonic-time guarantee inferred.

**Workload:** Move wall time across due, exact expiry and one millisecond beyond while changing idle state. At the observation point, check marker count and removal of the pending wait on each tick against the first-failure deadline.

**Local check:** `packages/pi-retry/test/transient-properties.test.ts` (existing). No SDK instrumentation found. Proposed **Always** at the workload observer; use `retry-respects-deadline` as the message and keep variable inputs in details.
