---
sut_path: /Users/michael/dev/pi-extensions
commit: a0f95ca6e401cf376877b7d3ad6d930682315618
updated: 2026-12-15
external_references: null
---

# Pi extension property catalog

These are hypotheses, not run results. P1 means lost work, wrong context or stalled progress; P2 means a narrower incorrect result or an exercise prerequisite. Each slug is a unique proposed assertion message. The two Unicode checks are local Hegel checks only; Always specifies their semantics, not a recommendation to run them in a hosted deployment. “Existing” identifies adjacent local checks, not verified SDK coverage. “New” marks the implementation targets of this pass. See [verification and the six resolved fault reports](evaluation/synthesis.md#resolution-verification) for results and limits.

## Assumptions

Use synthetic inputs and the [local topology](deployment-topology.md). Source paths in evidence are under `packages/`. Semantics follow [Antithesis assertions](https://antithesis.com/docs/product/writing_tests/assertions/): require nonempty observations for Always, a meaningful witness for Sometimes and an executed location for Reachable.

## Open Questions

No external project references supplied yet. The original torn-row question was resolved for pre-existing tails by the [append fix](../../faults/feedback-recorded-means-readable.md). No hosted run assumed.

## Persistence and coordination

Check what survives reopening, replay, ownership changes and partial updates.

### feedback-recorded-means-readable

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | A recorded report can be read exactly once after reopening, and resubmission is a duplicate. |
| Invariant | **Always** — check each acknowledged key against a fresh ledger and a second registration. |
| Antithesis angle | Interrupt a preceding JSONL write at different byte offsets, with and without a final newline. |
| Why it matters | A success note could mask a lost report. |
| [Evidence](properties/feedback-recorded-means-readable.md) | new · `packages/pi-feedback/test/feedback-properties.test.ts` |

**Open Questions:** None for pre-existing torn rows. A simultaneous short write by another process is outside this check.

### peers-repair-resumes

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | Reviewed resume of a valid journal reaches the same two replacement records before reconnect, without acquisition or config changes. |
| Invariant | **Always** — require successful Apply with zero acquisitions and a reconnect for every cut; at callback entry verify both records and digests, journal absence and unchanged configuration bytes. |
| Antithesis angle | Restart after journal creation, metadata rename or installed-record rename; allow a quiet apply. |
| Why it matters | A half-updated installation can strand the next launch. |
| [Evidence](properties/peers-repair-resumes.md) | native expansion · `packages/pi-peers/test/onboarding-repair.test.ts` |

**Open Questions:** None.

### peers-uncertain-send

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | After a possible write with lost response, later refusal alone must not turn an unknown outcome into definite non-admission. |
| Invariant | **Always** — classify every terminal reply using whether any prior write could have arrived. |
| Antithesis angle | Lose the reply, reconnect, then refuse or acknowledge a retry. |
| Why it matters | False certainty encourages duplicate sends. |
| [Evidence](properties/peers-uncertain-send.md) | existing · `packages/pi-peers/test/adapter-send-properties.test.ts` |

**Open Questions:** None.

### peers-waiter-released

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | An installed inbox waiter resolves to the first eligible event and leaves its slot available to a new wait. |
| Invariant | **Always** — compare each result and successor registration with ordered mail, abort, timeout and disconnect events. |
| Antithesis angle | Deliver mail just before abort; reverse the order, drain mail and reconnect. |
| Why it matters | A stale slot leaves the agent unable to wait again. |
| [Evidence](properties/peers-waiter-released.md) | existing · `packages/pi-peers/test/adapter-inbox-properties.test.ts` |

**Open Questions:** None.

### skills-reject-unreadable-state

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | An update against malformed or newer current settings must fail without changing the file or falling back to legacy data. |
| Invariant | **Always** — require the expected typed rejection and unchanged file bytes on every attempted update. |
| Antithesis angle | Leave a valid legacy file beside a damaged current one; try default and explicit overrides. |
| Why it matters | Fallback can silently discard newer preferences. |
| [Evidence](properties/skills-reject-unreadable-state.md) | existing · `packages/pi-skills/test/state-properties.test.ts` |

**Open Questions:** None.

### skills-registry-ownership

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety |
| Property | Late unregistration of an old policy must not remove the replacement for that session ID. |
| Invariant | **Always** — resolve the current policy after every owner change and compare its match result to the latest owner. |
| Antithesis angle | Register twice then deliver shutdown out of order. |
| Why it matters | A child may lose its parent’s current preferences. |
| [Evidence](properties/skills-registry-ownership.md) | existing · `packages/pi-skills/test/subagent-properties.test.ts` |

**Open Questions:** None.

### feedback-replay-idempotent

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety |
| Property | Permuting ledgers or copying identical event IDs must leave the ordered group projection unchanged. |
| Invariant | **Always** — compare complete group values for the original and merged histories. |
| Antithesis angle | Replay copied records around a resolution and a recurrence. |
| Why it matters | Duplicate signals can distort the work queue. |
| [Evidence](properties/feedback-replay-idempotent.md) | existing · `packages/pi-feedback/test/queue-properties.test.ts` |

**Open Questions:** None.

## Turn lifecycle

Distinguish an accepted answer, a scheduled retry and work that is still active.

### claude-first-result-wins

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | With no caller cancellation or prior capture error, after cleanup settles the first accepted SDK result determines the terminal outcome exactly once and no suffix is consumed. |
| Invariant | **Always** — compare every observed outcome, close count and consumed prefix with the synthetic producer. |
| Antithesis angle | Delay or reject iterator return after success or a typed failure. Release the gate before requiring completion. |
| Why it matters | Late cleanup can replace an accepted answer or trigger another turn. |
| [Evidence](properties/claude-first-result-wins.md) | new · `packages/pi-claude/test/provider-boundary.test.ts` |

**Open Questions:** None.

### retry-respects-deadline

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | A settled transient wait must not trigger after the original window, including when Pi was busy at the due time. |
| Invariant | **Always** — check marker count and removal of the pending wait on each tick against the first-failure deadline. |
| Antithesis angle | Move wall time across due, exact expiry and one millisecond beyond while changing idle state. |
| Why it matters | Unwanted retries can interrupt new work. |
| [Evidence](properties/retry-respects-deadline.md) | existing · `packages/pi-retry/test/transient-properties.test.ts` |

**Open Questions:** None.

### retry-resumes-when-idle

| Field | Check |
| --- | --- |
| Priority / type | P1 · Liveness |
| Property | A due, settled wait that was busy can produce one retry marker on the first eligible idle tick. |
| Invariant | **Sometimes** — witness a busy due tick followed by exactly one trigger with its timer cleared. |
| Antithesis angle | Hold busy until due, settle, then allow an idle check before expiry without cancellation. |
| Why it matters | A stuck widget can leave the session stalled. |
| [Evidence](properties/retry-resumes-when-idle.md) | existing · `packages/pi-retry/test/retry-lifecycle-properties.test.ts` |

**Open Questions:** None.

### coffee-late-child-ignored

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety |
| Property | A stopped child’s delayed exit must neither release nor restart a newer active hold. |
| Invariant | **Always** — compare live child identity and stop counts after each delayed notice. |
| Antithesis angle | Turn off then on while busy, then deliver the old child’s notice. |
| Why it matters | Wrong ownership can let the machine sleep during work. |
| [Evidence](properties/coffee-late-child-ignored.md) | existing · `packages/pi-coffee/test/lifecycle-properties.test.ts` |

**Open Questions:** None.

## History and display

Check what the model and the terminal actually receive, not just internal state.

### history-branch-isolation

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | After a partial warm-up and branch switch, search and read must agree with a cold index of only the active branch. |
| Invariant | **Always** — compare returned IDs, text and compaction flags with a fresh branch copy and a naive scan. |
| Antithesis angle | Interrupt warming, fork from a shared ancestor, then alternate reads and searches. |
| Why it matters | A stale hit gives the model context from a discarded branch. |
| [Evidence](properties/history-branch-isolation.md) | existing · `packages/pi-search/test/history-properties.test.ts` |

**Open Questions:** None.

### history-unicode-clipping

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | Well-formed session text must remain well-formed in search excerpts, linked previews, read parts and aggregate output. |
| Invariant | **Always** — check every returned text field for unpaired surrogates and verify the source hit or part is present. |
| Antithesis angle | Place non-BMP characters across left and right clip boundaries and vary rank, neighboring parts and call direction. |
| Why it matters | A damaged scalar can reach the model or differ after UTF-8 transport. |
| [Evidence](properties/history-unicode-clipping.md) | new · `packages/pi-search/test/search-output-properties.test.ts` |

**Open Questions:** None.

### history-unicode-regex-counts

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety |
| Property | A Unicode zero-width query must rank parts by actual match count up to the cap, breaking equal counts by newer entry. |
| Invariant | **Always** — compare ordered IDs and scores with native matchAll on each original message. |
| Antithesis angle | Alternate supplementary and BMP text with equal scalar counts; repeat after warming. |
| Why it matters | A repeated empty match can promote a less relevant hit. |
| [Evidence](properties/history-unicode-regex-counts.md) | new · `packages/pi-search/test/history-properties.test.ts` |

**Open Questions:** None.

### scrollback-reply-continuity

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | Consecutive visible reply markers must form a contiguous slice of the fixture’s reply sequence across scrolling and resizing. |
| Invariant | **Always** — compare every adjacent marker with the next ID in fixture order, ignoring wrapped continuation rows. |
| Antithesis angle | Interleave line, page and end jumps with narrow and wide redraws. |
| Why it matters | A correct sticky label can still conceal omitted or repeated answer lines. |
| [Evidence](properties/scrollback-reply-continuity.md) | new · `packages/pi-scrollback/test/bombadil/scroll.bombadil.ts` |

**Open Questions:** None.

### scrollback-owner-crossing

| Field | Check |
| --- | --- |
| Priority / type | P2 · Reachability |
| Property | The guide reaches a wrapped prompt, crosses its ownership boundary in both directions and restores the live view. |
| Invariant | **Reachable** — mark completion only at the final guided phase after the narrow and wide transitions. |
| Antithesis angle | Reflow the multiline final prompt while moving between replies 11 and 12. |
| Why it matters | Without the crossing, owner checks may never exercise a change of prompt. |
| [Evidence](properties/scrollback-owner-crossing.md) | existing · `packages/pi-scrollback/test/bombadil/scroll.bombadil.ts` |

**Open Questions:** None.

### vim-pending-resize

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety |
| Property | Resolving a pending edit after a resize must produce the same draft and mode as the no-resize sequence. |
| Invariant | **Always** — compare paired snapshots for every guided prefix and suffix. |
| Antithesis angle | Resize between operator and motion or cancellation while the editor is active. |
| Why it matters | A dropped operator can change or submit unintended text. |
| [Evidence](properties/vim-pending-resize.md) | existing · `packages/pi-vim/test/bombadil/vim.bombadil.ts` |

**Open Questions:** None.
