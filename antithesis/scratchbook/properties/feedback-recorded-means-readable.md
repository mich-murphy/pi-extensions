
# feedback-recorded-means-readable

**Source:** `pi-feedback/feedback.ts:registerFeedback → ledger.ts:appendEvent, parseLedger`.

At discovery the README described both restart deduplication and loss of the row after a torn tail. The stronger contract concerns the success status, not recovery of the torn row. Observe notes and readable rows before retry; use a distinct session/key from the prefix.

**Workload:** Interrupt a preceding JSONL write at different byte offsets, with and without a final newline. At the observation point, check each acknowledged key against a fresh ledger and a second registration.

**Local check:** `packages/pi-feedback/test/feedback-properties.test.ts` (new). No SDK instrumentation found. Proposed **Always** at the workload observer; use `feedback-recorded-means-readable` as the message and keep variable inputs in details.

## Open Questions

None for the tested sequence.

## Investigation Log

### Meaning of a recorded report

Examined `pi-feedback/README.md` (What it records, Ledger), `feedback.ts:record` and `ledger.ts:appendEvent`. The README promises repeat detection after restart but explicitly documents skipping the next row after a torn write. The tool acknowledges the append and files a note without checking readability. No separate acknowledgment rule for the torn-tail case was found. The test adopts fresh readability as a proposed status contract; if append success alone is intended, this is a limitation of the status semantics, not a violation of the documented parser behavior.

### Follow-up on `c003f56c`

[The writer](../../../packages/pi-feedback/ledger.ts#L349) now supplies a missing separator for a pre-existing tail. Replaying the fixture produced a readable report and a duplicate response on reopen. This does not recover previously lost reports or make a promise about simultaneous short writes. See the [resolution](../../../faults/feedback-recorded-means-readable.md).
