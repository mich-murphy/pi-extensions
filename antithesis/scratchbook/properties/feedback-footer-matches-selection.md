# feedback-footer-matches-selection

**Source:** `pi-feedback/footer.ts:16-73` (`createFooter`), `pi-feedback/review.ts:4-6` (`awaitsReview` = `selectCandidate(events) !== undefined`), `pi-feedback/feedback.ts:526-529` (`refreshFooter`), `feedback.ts:570-572` (toggle change), `feedback.ts:614-619` (session start after compaction, `session_compact`), `feedback.ts:567`, `:676`, `:752` (after triage and recorded reports). Found by the lifecycle pass.

**Claim under test:** `README.md:21`: "the footer shows `feedback ●` while recording is on and the ledger has a group that `/feedback triage` would pick. The extension reads the ledger again at session start, after compaction, after `/feedback triage`, and after a report is recorded, not on every turn."

**Invariant:** **Always** (`feedback-footer-matches-selection`). At each quiescent point after one of the listed triggers, the footer entry is `feedback ●` exactly when recording is on, the session has a UI, and `selectCandidate` on the ledger as it stood at that trigger returns a group. Otherwise it is cleared. Always fits because each settled state either matches or doesn't.

**Scope:** The README promises refreshes only at those triggers, so another process changing the ledger between triggers (for example `pi-feedback triage sync` in a terminal) legitimately leaves the footer stale until the next one. The oracle must use the ledger as of the last trigger, not the current file.

**Antithesis and terminal angle:** The real TUI renders the status from `setStatus`. A Bombadil spec can check the rendered footer against a fixture ledger after toggles, `/compact`, `/feedback triage` with a stub triage, and reports. Antithesis adds concurrent writers between triggers.

**Instrumentation:** None in the SUT. The Bombadil probe (`packages/pi-feedback/test/bombadil/feedback-probe.ts`) is a second extension that renders an oracle line below the editor. It isn't part of pi-feedback.

**Existing local check:** `packages/pi-feedback/test/bombadil/feedback.bombadil.ts` › `footerMatchesSelection` and `noDotWhileRecordingOff`, run by `npm run test:bombadil:feedback` and the `Bombadil feedback` job in `.github/workflows/bombadil.yml`. It runs the real `packages/pi-feedback/index.ts` in the pinned Pi 1.10.0 TUI, offline, with a scripted model (`feedback-model.ts`) and a temporary agent dir seeded by `feedback-ledger.ts`. The details are under [Bombadil spec](#bombadil-spec). Also `packages/pi-feedback/test/footer-properties.test.ts` › "footer status" › "is `feedback ●` exactly when recording is on and triage would pick a group" (Hegel; it replaces the reader with a stub, so it doesn't read a real file). `packages/pi-feedback/test/footer.test.ts` › "shows `feedback ●` at session start when a ready group exists", "clears at once when recording goes off and comes back when it goes on", "starts hidden in a session saved with recording off", "never touches the footer without UI", "re-reads after compaction, triage and a recorded report, not on each turn".

**Next local test:** None locally. Antithesis could add a concurrent ledger writer between triggers.

## Bombadil spec

**Actions:** with the editor empty and the oracle settled, the spec types one of these, then presses Enter:

- `/feedback` (toggle)
- `/feedback on` or `/feedback off`
- `/feedback <word> broke|stalled` (a user report)
- the prompts `fail`, `report` and `both`, which make the scripted model call a failing extension tool, `harness_feedback`, or both
- `/compact`
- `/new`
- `/ledger <seed>`, which replaces the ledger the way another process would, without a trigger
- a resize

The seeds are `none`, `ready` (two sessions), `single` (one session), `suppressed` (a `recorded` verdict after the records), `resolved` and `unattributed` (three sessions, owner not fixable here). `FEEDBACK_BOMBADIL_SEED` picks the starting ledger; CI starts from `suppressed`.

**Oracle:** at each trigger the probe sees (session start, a new `pi-feedback-toggle` or `feedback-report` session entry, `session_compact`), it reads the ledger with the package's `readLedger` and runs `selectCandidate`, the function `/feedback triage` uses. It takes the recording state from the last persisted `pi-feedback-toggle` entry for the session. The probe never reads the footer or pi-feedback's in-memory state. The expected value is therefore the README's own definition, "triage would pick a group", computed from the file as it stood at the trigger. A ledger change made by `/ledger` with no trigger leaves both the footer and the oracle stale, as the Scope section allows. The probe marks the line `pending` from Enter until 1 s after the last agent, compaction or ledger-read activity. The spec checks only `settled` frames, and `oracleSettles` requires it to settle within 20 s. Lint bans code comments, so this justification lives here rather than in the spec file.

**Campaign (2026-12-16):** three `bombadil terminal test` runs of 2 minutes each (Bombadil 0.8.1, which has no seed option), starting from `none`, `ready` and `suppressed`. All three ran to the time limit with no violation. Each run had about 1,060 states, between 200 and 205 settled frames, 8 to 12 footer flips, and every settled combination: dot shown, hidden while recording, and hidden while off. Every action kind ran in each campaign. The traces are in the worktree's `node_modules/.cache/bombadil-feedback/campaign-{none,ready,suppressed}.bin`.

**Non-vacuity:** two wrappers outside the repo loaded `index.ts` with `ctx.ui.setStatus("feedback", …)` replaced. Forcing `feedback ●` from the `none` seed failed `footerMatchesSelection` at the first settled frame (2.0 s, `expectedShown: false`, `footerShown: true`). Forcing it clear from the `ready` seed failed at 1.9 s (`expectedShown: true`, `footerShown: false`).

## Open Questions

None.
