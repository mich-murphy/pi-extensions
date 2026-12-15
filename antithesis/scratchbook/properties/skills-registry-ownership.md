
# skills-registry-ownership

**Source:** `pi-skills/session-registry.ts:registerSession, unregisterSession, sessionPolicy`.

Use distinct match results, not object equality with the safe wrapper. Also remove the current owner and check absence. This does not assume the host reuses an extension instance on session switches.

**Workload:** Register twice then deliver shutdown out of order. At the observation point, resolve the current policy after every owner change and compare its match result to the latest owner.

**Local check:** `packages/pi-skills/test/subagent-properties.test.ts` (existing). No SDK instrumentation found. Proposed **Always** at the workload observer; use `skills-registry-ownership` as the message and keep variable inputs in details.
