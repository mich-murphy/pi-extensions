# Feedback reports `recorded` when a torn ledger tail hides the new row

**Resolved in `c003f56c`.** [The append path](../packages/pi-feedback/ledger.ts#L349) now checks the last byte of the open ledger before each chunk and includes a missing newline in the same append as the new data. With the one-byte tail, the same report went from zero readable matches and a second `recorded` on `ead5f3b5` to one match and `duplicate` on retry. The torn row itself is still skipped. This covers an existing torn tail, not a second writer failing between the check and the append.

**Original base:** unchanged `pi-feedback` product in the local research checkout. The [scratchbook](../antithesis/scratchbook/sut-analysis.md) pins source commit `a0f95ca6e401cf376877b7d3ad6d930682315618`.

**Run:**

```sh
HEGEL_SEED=12345 npm run test:properties -- packages/pi-feedback/test/feedback-properties.test.ts -t feedback-recorded-means-readable
HEGEL_SEED=12345 npm run test:properties -- packages/pi-feedback/test/feedback-properties.test.ts -t 'feedback-recorded-means-readable after a lone opening brace'
```

The adjacent feedback and ledger baseline passed all 16 tests before adding the property. In the focused run the newline-terminated control passed; the unterminated property and the fixed example failed. The fixed example also failed when rerun alone. The final adjacent run reported 17 passed and 2 failed (the two tests for this same fault).

**Reduced reproduction:** Use the existing disposable feedback fixture. Record a valid report in session `prefix`, then append one byte, `{`, to its JSONL file without a newline. In session `next`, submit the distinct `Synthetic report` report. Read the ledger and count new feedback notes before retrying the same report through a fresh `registerFeedback` on the same session and file. Hegel reduced the cut to `torn row bytes = 1`.

| Observation | Observed | Expected if acknowledged |
| --- | --- | --- |
| First report status | `recorded` | `recorded` |
| New feedback notes before retry | `1` | `1` |
| Matching readable rows before retry | `[]` | One (`workaround`, `pi-claude`, `Synthetic report`) |
| Retry status through fresh registration | `recorded` | `duplicate` |

**Mechanism (from source):** [`appendEvent`](../packages/pi-feedback/ledger.ts) appends JSON followed by a newline, with no separator before the JSON. The torn `{` and new JSON form one invalid line, which `parseLedger` skips. The [Ledger documentation](../packages/pi-feedback/README.md#ledger) already describes losing the next row after a torn write. The higher-level fault is that [`registerFeedback`](../packages/pi-feedback/feedback.ts) writes a filing note and returns `recorded` after the append succeeds even though the reader cannot see the report. A fresh registration builds its duplicate keys from readable rows and therefore accepts that same report again. The property does not require recovery of the torn row; a failed result without a filing note is allowed for the unterminated case.
