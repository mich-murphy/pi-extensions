
# scrollback-owner-crossing

**Source:** `pi-scrollback/context.ts:selectPrompt; host.ts:promptIndexCache`.

Observe ownerCrossing in the spec and capture the final transcript separately from the reach marker. The existing formula combines guided progress within 30 seconds with sticky row checks.

**Workload:** Reflow the multiline final prompt while moving between replies 11 and 12. At the observation point, mark completion only at the final guided phase after the narrow and wide transitions.

**Local check:** `packages/pi-scrollback/test/bombadil/scroll.bombadil.ts` (existing). No SDK instrumentation found. Proposed **Reachable** at the workload observer; use `scrollback-owner-crossing` as the message and keep variable inputs in details.
