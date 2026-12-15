# Reading one history part can return a broken surrogate pair

**Original reproduction** on `a0f95ca6` with the added tests, also reproduced on `ead5f3b5` (Node 26.14.0, Hegel 0.6.5):

```sh
HEGEL_SEED=12345 npm run test:properties -- packages/pi-search/test/search-output-properties.test.ts -t 'read parts preserve Unicode'
```

**Reduced case.** Append `"a".repeat(2999) + "🚀"` as one user message and call `readHistoryOutput` with its ID. No other entry or compaction is needed.

**Expected and observed.** The returned prefix should be well-formed. Both `data.parts[0].text` and the rendered output end the retained body with lone `0xD83D` (body offset 2999). Hegel found the same split with a run of U+10000 after one ASCII character.

**Mechanism.** `readHistoryOutput` slices each part at a fixed 3000 UTF-16 units before rendering. The aggregate budget is not reached. This failure affects structured consumers as well as the displayed text.

## Resolved in `c003f56c`

The read prefix now stops before a split scalar. The example kept 2,999 `a` characters and the notice counted both omitted units (`2 chars cut`). Structured and rendered strings were well-formed.

[Fixed source](../packages/pi-search/history.ts#L893) · [Regression examples](../packages/pi-search/test/history.test.ts) · [Catalog evidence](../antithesis/scratchbook/properties/history-unicode-clipping.md)
