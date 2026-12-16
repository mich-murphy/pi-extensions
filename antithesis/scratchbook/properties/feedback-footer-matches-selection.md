# feedback-footer-matches-selection

**Source:** `pi-feedback/footer.ts:16-73` (`createFooter`), `pi-feedback/review.ts:4-6` (`awaitsReview` = `selectCandidate(events) !== undefined`), `pi-feedback/feedback.ts:526-529` (`refreshFooter`), `feedback.ts:570-572` (toggle change), `feedback.ts:614-619` (session start after compaction, `session_compact`), `feedback.ts:567`, `:676`, `:752` (after triage and recorded reports). Found by the lifecycle pass.

**Claim under test:** `README.md:21`: "the footer shows `feedback ●` while recording is on and the ledger has a group that `/feedback triage` would pick. The extension reads the ledger again at session start, after compaction, after `/feedback triage`, and after a report is recorded, not on every turn."

**Invariant:** **Always** (`feedback-footer-matches-selection`). At each quiescent point after one of the listed triggers, the footer entry is `feedback ●` exactly when recording is on, the session has a UI, and `selectCandidate` on the ledger as it stood at that trigger returns a group. Otherwise it is cleared. Always fits because each settled state either matches or doesn't.

**Scope:** The README promises refreshes only at those triggers, so another process changing the ledger between triggers (for example `pi-feedback triage sync` in a terminal) legitimately leaves the footer stale until the next one. The oracle must use the ledger as of the last trigger, not the current file.

**Antithesis and terminal angle:** The real TUI renders the status from `setStatus`. A Bombadil spec can check the rendered footer against a fixture ledger after toggles, `/compact`, `/feedback triage` with a stub triage, and reports. Antithesis adds concurrent writers between triggers.

**Instrumentation:** None exists. The fake-Pi tests observe `setStatus`; the TUI shows it on screen.

**Existing local check:** `packages/pi-feedback/test/footer-properties.test.ts` › "footer status" › "is `feedback ●` exactly when recording is on and triage would pick a group" (Hegel; it replaces the reader with a stub, so it doesn't read a real file). `packages/pi-feedback/test/footer.test.ts` › "shows `feedback ●` at session start when a ready group exists", "clears at once when recording goes off and comes back when it goes on", "starts hidden in a session saved with recording off", "never touches the footer without UI", "re-reads after compaction, triage and a recorded report, not on each turn".

**Next local test:** Bombadil TUI spec. The fake-Pi model is already covered by Hegel, but the rendered footer isn't.

## Open Questions

None.
