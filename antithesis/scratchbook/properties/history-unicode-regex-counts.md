
# history-unicode-regex-counts

**Source:** `pi-search/history.ts:regexCount, regexRanking, marksIn`.

Use a global Unicode lookahead and distinct short texts to avoid excerpt deduplication. Native iteration advances over one full code point; the original implementation incremented `lastIndex` by one code unit after zero-width matches. Since `c003f56c`, both ranking and excerpt marking use native iteration. Concrete score, order and excerpt examples in `pi-search/test/history.test.ts` supply a separate oracle. Apply the source-defined cap of 20 and score 1 + log(count).

**Workload:** Alternate supplementary and BMP text with equal scalar counts; repeat after warming. At the observation point, compare ordered IDs and scores with native matchAll on each original message.

**Local check:** `packages/pi-search/test/history-properties.test.ts` (new). No SDK instrumentation found. Local Hegel only. Semantics equivalent to **Always**; use `history-unicode-regex-counts` as the message and keep variable inputs in details.
