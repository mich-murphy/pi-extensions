
# scrollback-reply-continuity

**Source:** `pi-scrollback/host.ts:createHostAdapter; test/bombadil/scroll-prompts.ts:replyText`.

Use the real fullscreen grid above the editor and exclude emulator scrollback. Generate expected marker order from the independent transcript fixture, not from the previous screen. Check at least one cross-turn pair is observed.

**Workload:** Interleave line, page and end jumps with narrow and wide redraws. At the observation point, compare every adjacent marker with the next ID in fixture order, ignoring wrapped continuation rows.

**Local check:** `packages/pi-scrollback/test/bombadil/scroll.bombadil.ts` (new). No SDK instrumentation found. Proposed **Always** at the workload observer; use `scrollback-reply-continuity` as the message and keep variable inputs in details.
