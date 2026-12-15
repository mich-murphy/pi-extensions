---
sut_path: /Users/michael/dev/pi-extensions
commit: a0f95ca6e401cf376877b7d3ad6d930682315618
updated: 2026-12-15
external_references: null
---

# Portfolio evaluation

- **Gap filled:** [observer blind spots](wildcard.md) added reply continuity and Unicode integrity at the actual output boundary. The two history properties separate text damage from match-count inflation.
- **Refinements applied:** [implementability](implementability.md) narrowed the cleanup postcondition to a settled iterator and specified the retry clock. [Fault fit](antithesis-fit.md) separates local data generation from restart and ordering experiments.
- **Bias retained:** [coverage balance](coverage-balance.md) favors reproducible local fixtures over live systems. The native example now enumerates the three journal-present prefixes, but seeding them does not test real power loss.

## Resolution verification

The original failures below are historical. On `37562bfa` plus the original tests (`ead5f3b5`), a clean lockfile install reproduced all eight failures. On `c003f56c`, the same three regression files are unchanged and all six [reported issues](#failure-index) have fixes.

| Command or probe | Result on the fixes |
| --- | --- |
| `HEGEL_SEED=12345 npm run test:properties` | 471 tests passed across 114 files, 2,000 examples configured per property. The suite grew on the newer base. |
| `HEGEL_SEED=6637200855563839825 npm run test:properties -- packages/pi-search/test/history-properties.test.ts packages/pi-search/test/search-output-properties.test.ts packages/pi-feedback/test/feedback-properties.test.ts -t 'Unicode\|feedback-recorded-means-readable'` | All nine selected tests passed; ten unrelated tests filtered out. |
| Search examples in `packages/pi-search/test/history.test.ts` | Nine failed on the old code, one control passed. All ten passed on the fix; 42 tests passed across the search package. |
| Feedback reopen after a lone opening brace | One readable report and a duplicate response on retry, instead of zero readable reports and a second success. |
| Multi-chunk append after a partial UTF-8 character | All 512 new rows matched; one malformed row skipped. Checked the entire 1,120,844-byte file against the original bytes plus a separator and the appended rows. |

No live provider or hosted Antithesis run. The feedback fix addresses an existing incomplete tail, not a concurrent process failing between the last-byte check and append.

## Local verification

Reproduce from the repository root with the added tests on the source revision above. Node 26.14.0, Hegel 0.6.5, Vitest 5.1.2 and Bombadil 0.8.1. The pinned Bombadil CLI lacks `skill show`; the terminal commands and formulas use that version’s CLI help and installed declarations.

| Command | Observation |
| --- | --- |
| `HEGEL_SEED=12345 npm run test:properties` | 2,000 cases configured per property. 108 files, 431 tests passed, 8 failed. Hegel stops and shrinks failing examples; these are test counts, not generated input counts. |
| `npm run test:bombadil:scrollback` | Baseline and changed spec completed the two-minute limit without violation. The new run sampled 1,100 screens; 110 contained both T11 and T12 reply markers. |
| `node_modules/.bin/vitest run packages/pi-peers/test/onboarding-repair.test.ts` | 12 passed including all three journal prefixes. Seeded files and a real native helper, not process kills. |

The two original history properties passed before the additions. All six new history cases failed again on focused replay. Direct calls to `searchHistoryOutput` and `readHistoryOutput` with intact input reproduced the malformed strings before serialization and the incorrect regex ordering. A separate 1,048,576-character prefix followed by a second entry returned the one expected `needle` hit across an index block boundary.

The feedback property with a terminating newline passed; the unterminated property and one-byte regression both failed on replay. The Claude property passed on replay with mandatory witnesses for stop, length and typed failure crossed with successful and rejecting close, plus empty and multi-event prefixes. In a disposable negative control, deleting T12L021 from the terminal fixture caused `repliesStayContiguous` to fail on T12L020 followed by T12L022. This intentional fixture mutation is not a product fault.

## Failure index

- [Feedback acknowledgment](../../../faults/feedback-recorded-means-readable.md): two original failures, fixed for pre-existing torn rows.
- [Regex ranking](../../../faults/history-unicode-regex-counts.md): one failing test.
- [Search excerpts](../../../faults/history-excerpt-splits-unicode.md): one failing test.
- [Linked previews](../../../faults/history-link-splits-unicode.md): two failing directions in one formatter.
- [Read parts](../../../faults/history-read-part-splits-unicode.md) and [joined windows](../../../faults/history-read-window-splits-unicode.md): one failure each, independently reproducible.

## Assumptions

The catalog is a prioritized selection, not an assertion that every package contract has a new test. Existing checks are reused where practical.

## Open Questions

No tenant, production traces or external scope answer available.
