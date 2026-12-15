# Linked tool previews can corrupt Unicode even when the hit is intact

**Original reproduction** on `a0f95ca6` with the added tests, also reproduced on `ead5f3b5` (Node 26.14.0, Hegel 0.6.5):

```sh
HEGEL_SEED=12345 npm run test:properties -- packages/pi-search/test/search-output-properties.test.ts -t 'linked .* preview preserves Unicode'
```

**Reduced case.** Pair an `example` tool call and its result. Search for `needle` placed in one side. For a result preview use `"a".repeat(239) + "🚀"` as the result. For a call preview use `{ value: "a".repeat(133) + "🚀" }` as the arguments and `needle` as the result.

**Expected and observed.** The linked text should stay well-formed in both directions. In both examples the hit excerpt was intact but `output.text` contained a lone `0xD83D` at the end of the preview. Hegel also found both directions with U+10000.

**Mechanism.** `linkFor` cuts the result at 240 UTF-16 units and the serialized call at 144. The JSON prefix before the value is ten units. Both cuts can land inside the final scalar. The two directions share the linked-preview formatter.

## Resolved in `c003f56c`

Both directions use the same code-point-safe slice as the excerpt. In the examples above the rendered previews ended at the last complete `a` and the matched excerpts remained intact.

[Fixed source](../packages/pi-search/history.ts#L726) · [Regression examples](../packages/pi-search/test/history.test.ts) · [Catalog evidence](../antithesis/scratchbook/properties/history-unicode-clipping.md)
