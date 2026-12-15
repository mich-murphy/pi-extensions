
# peers-waiter-released

**Source:** `pi-peers/adapter/session.ts:AdapterSession.waitForMessage, take`.

Start connected with an empty inbox. An already nonempty inbox takes a different fast path. Observe timer cleanup and the next wait; do not rely on promise resolution alone to detect a stale listener.

**Workload:** Deliver mail just before abort; reverse the order, drain mail and reconnect. At the observation point, compare each result and successor registration with ordered mail, abort, timeout and disconnect events.

**Local check:** `packages/pi-peers/test/adapter-inbox-properties.test.ts` (existing). No SDK instrumentation found. Proposed **Always** at the workload observer; use `peers-waiter-released` as the message and keep variable inputs in details.
