# The total history read budget can split Unicode across intact parts

**Reproduce** on `a0f95ca6` with the added tests (Node 26.14.0, Hegel 0.6.5):

```sh
HEGEL_SEED=12345 npm run test:properties -- packages/pi-search/test/search-output-properties.test.ts -t 'a truncated read window'
```

**Reduced case.** Using `newSession()` from the search fixture, append three user messages: `"a".repeat(3000)`, `"b".repeat(3000)` and `"🚀".repeat(1499)`. Read the first ID with `after: 2`.

**Expected and observed.** The displayed window should be well-formed even when truncated. All three structured parts were intact, but the joined text contained lone `0xD83D` at offset 8999 immediately before the truncation notice. The property checks that no individual part was cut.

**Mechanism.** `readHistoryOutput` joins headers and bodies before slicing the aggregate at 9000 UTF-16 units. This is a separate boundary from the per-part slice; the header and separator lengths affect where the aggregate cut falls.

[Source](../packages/pi-search/history.ts#L913) · [Catalog evidence](../antithesis/scratchbook/properties/history-unicode-clipping.md)
