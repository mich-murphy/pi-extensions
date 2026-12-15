# Unicode lookaheads can inflate a history hit’s score

**Reproduce** on `a0f95ca6` with the added tests (Node 26.14.0, Hegel 0.6.5):

```sh
HEGEL_SEED=12345 npm run test:properties -- packages/pi-search/test/history-properties.test.ts -t 'Unicode zero-width regex scores'
```

**Reduced case.** Append `🚀a` and then `ba` as separate user messages. Search for `/(?=.)/u`. Native `matchAll` with the global Unicode flag yields two matches in each string.

**Expected and observed.** Both should score `1 + ln(2)` and the newer `ba` should win the tie. The older `🚀a` came first at `3.995732273553991` (20 matches), ahead of `ba` at `1.6931471805599454` (two). Hegel also shrank the failure to one message, `🚀:0`, with no warm-up.

**Mechanism.** `regexCount` increments `lastIndex` by one code unit after an empty match. A Unicode regex starting inside the surrogate pair can revisit its beginning. The 20-match cap bounds the loop but masks the miscount. `regexRanking` uses that count directly. The independent oracle uses native `matchAll`, with the same cap and newest-first tie break.

[Source](../packages/pi-search/history.ts#L499) · [Catalog evidence](../antithesis/scratchbook/properties/history-unicode-regex-counts.md)
