
# history-branch-isolation

**Source:** `pi-search/history.ts:cachedIndex, warmIndex, indexFor`.

Clone entries to avoid exercising the same WeakMap cache on both sides. Include an absent sibling ID, stale unique query term and changed first-kept entry. Log the prefix-rejection decision at cachedIndex for replay.

**Workload:** Interrupt warming, fork from a shared ancestor, then alternate reads and searches. At the observation point, compare returned IDs, text and compaction flags with a fresh branch copy and a naive scan.

**Local check:** `packages/pi-search/test/history-properties.test.ts` (existing). No SDK instrumentation found. Proposed **Always** at the workload observer; use `history-branch-isolation` as the message and keep variable inputs in details.
