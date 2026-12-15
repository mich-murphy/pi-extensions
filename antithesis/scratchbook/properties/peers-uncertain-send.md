
# peers-uncertain-send

**Source:** `pi-peers/adapter/send.ts:sendWithRetries, terminalReply`.

Track one logical message across distinct request IDs. A clean pre-write miss followed by refusal is the negative control; a positive admission resolves uncertainty. Record the possible-write transition separately from the final code.

**Workload:** Lose the reply, reconnect, then refuse or acknowledge a retry. At the observation point, classify every terminal reply using whether any prior write could have arrived.

**Local check:** `packages/pi-peers/test/adapter-send-properties.test.ts` (existing). No SDK instrumentation found. Proposed **Always** at the workload observer; use `peers-uncertain-send` as the message and keep variable inputs in details.
