# feedback-footer-latest-wins

**Source:** `pi-feedback/footer.ts:21-30` (`show` drops the host if `setStatus` throws), `footer.ts:32-43` (`available` sets `unread` with no sequence check), `footer.ts:49-52` (`detach` bumps `latest`), `footer.ts:53-69` (`refresh` with `evaluation === latest` checks at 64 and 66), `footer.ts:70-71` (`note`), `pi-feedback/feedback.ts:630-634` (`session_shutdown` detaches first). This merges two of the parent's candidates: "a stale footer read never overwrites a newer one" and "no UI call after shutdown".

**Mechanism:** Each refresh takes a sequence number. The status is written only when that number is still the latest after the read resolves, and `detach` invalidates reads in flight. After `detach`, `host` is undefined, so later refreshes don't call `setStatus`. A stale context that throws (Pi documents that captured contexts throw after session replacement) is caught and drops the host.

**Divergence found (offline probe):** Two refreshes, with the newer read resolving first with no ready group and the older read then rejecting with `EACCES`. Status calls were `[undefined]`, which is correct. `footer.note()` returned " Reading it for the footer failed: EACCES.", so the next `/feedback` message reports a stale failure, although the latest read succeeded. `unread` is written in `available` before the sequence check (`footer.ts:35`, `:39`). The README says "If the read fails… the next `/feedback on` or `off` message says why".

**Invariant:** **Always** (`feedback-footer-latest-wins`). After all reads settle: the status equals the outcome of the last refresh started; the `/feedback` note's footer clause reflects that same refresh; and no `setStatus` call happens after `session_shutdown` has begun. Always fits because each is wrong whenever observed.

**Antithesis angle:** Read latency and failure order are the whole property: overlapping refreshes from `session_start` (awaiting compaction), `session_compact`, a report and a toggle. Inject reader latency and `EACCES` with a custom fault (`chmod` of the ledger, as in `test/property-fixture.ts:20-29`).

**Instrumentation:** None exists. A workload observer that wraps `setStatus` and `notify` is enough.

**Existing local check:** `packages/pi-feedback/test/footer.test.ts` › "a stale evaluation doesn't overwrite a newer one" (one fixed order, both reads succeed), "makes no UI call after session_shutdown", "a failed read leaves the status cleared and shows in the /feedback message" (single read). None covers a stale failure.

**Next local test:** Hegel with controlled promises: generate refresh sequences and resolution orders, and compare against a model in which the last refresh wins. This would catch the stale note at once.

## Local check (2026-12-16)

- Test: `packages/pi-feedback/test/footer-properties.test.ts` › "footer status" › "and the /feedback note follow the last refresh started, whatever order its reads settle in, and nothing sets the status after shutdown". Reads are controlled promises settled, resolved or rejected in a drawn order, interleaved with compaction, `/feedback triage`, `on`, `off` and shutdown. After each step the status is compared with a model where the last refresh started wins; at the end the exact `/feedback off` message is compared.
- Failing before: Run against the `072dd237` source with the `c5a108b7` tests (seed 12345). Shrunk counterexample: one step, `off`, then the startup read fails with `EACCES: read 1`. The message ended with " Reading it for the footer failed: EACCES: read 1." although that read was stale.
- Fix (`aa845b16`): the read's outcome is returned, and `unread` and the status are set together only when the refresh is still the latest.
- Passing after: 1000 cases, and the existing `footer.test.ts`.

## Review round 2 (2026-12-16)

- Reach labels now require the case they name: "stale success" only when a stale read succeeds, "after shutdown" only when a step or read settles after shutdown, "failure noted" only when the note is set. All footer mutations, F1 to F5, are caught.

## Open Questions

None.
