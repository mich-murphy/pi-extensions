
# history-unicode-clipping

**Source:** `pi-search/history.ts:excerpt, linkFor, readHistoryOutput`.

Check strings before JSON serialization or terminal rendering. The budgets are UTF-16 offsets: excerpt tiers 1600/700/500/260, links 240/144, parts 3000, joined output 9000. Generate intact controls as well as splits. The invariant is scalar integrity, not grapheme preservation.

**Workload:** Place non-BMP characters across left and right clip boundaries and vary rank, neighboring parts and call direction. At the observation point, check every returned text field for unpaired surrogates and verify the source hit or part is present.

**Local check:** `packages/pi-search/test/search-output-properties.test.ts` (new). No SDK instrumentation found. Local Hegel only. Semantics equivalent to **Always**; use `history-unicode-clipping` as the message and keep variable inputs in details.
