# Search excerpts can lose half of a Unicode character at either edge

**Original reproduction** on `a0f95ca6` with the added tests, also reproduced on `ead5f3b5` (Node 26.14.0, Hegel 0.6.5):

```sh
HEGEL_SEED=12345 npm run test:properties -- packages/pi-search/test/search-output-properties.test.ts -t 'search excerpts preserve Unicode'
```

**Reduced case.** Search a single user message `"a".repeat(1599) + "🚀"` for `/a/`. For the other edge use `"🚀" + "a".repeat(559) + "needle" + "a".repeat(1600)` and search for `needle`.

**Expected and observed.** Both the structured excerpt and displayed text should be well-formed. The first excerpt contains lone `0xD83D` at offset 1599. The second starts with an ellipsis and lone `0xDE80` at offset 1. Moving the first rocket one unit earlier and appending `a` leaves both outputs intact.

**Mechanism.** `excerpt` computes the window in UTF-16 code units. Its slice can end between a pair or start at the trailing half. This is distinct from linked previews: neither reproduction contains a tool call.

## Resolved in `c003f56c`

Both edges of the excerpt now move inward when a UTF-16 offset would split a pair. Both examples above returned intact structured and displayed text, and the adjacent control still kept the rocket.

[Fixed source](../packages/pi-search/history.ts#L683) · [Regression examples](../packages/pi-search/test/history.test.ts) · [Catalog evidence](../antithesis/scratchbook/properties/history-unicode-clipping.md)
