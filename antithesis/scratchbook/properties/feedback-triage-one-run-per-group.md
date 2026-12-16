# feedback-triage-one-run-per-group

**Source:** `pi-feedback/triage-run.ts:458-478` (`prepare` reads the ledger and selects), `triage-run.ts:449` (the `triage` row is appended only at the end), `triage-run.ts:172-197` (a unique branch per run from `randomUUID`), `pi-feedback/toggle.ts:127-131` and `feedback.ts:550-569` (`/feedback triage` runs the CLI from any session). Found by the concurrency and wildcard passes.

**Mechanism:** Selection is based on the ledger as read in `prepare`. Nothing records that a run has started: no lock file, and no "running" row. Two triage processes started before either appends its `triage` row both pick the same top group. Each creates its own worktree and branch, so they don't collide in git, and each can run the model, the gates and `gh pr create`. That gives two pull requests for one group and two model runs' cost. A run lasts minutes (model up to 30 minutes, gates up to 30), so the window is wide.

**Invariant:** **Always** (`feedback-triage-one-run-per-group`). At most one triage run per group is between selection and its `triage` row at any time. The workload observes this through trace directories and the `gh` log. Always fits because overlapping runs on one group are wrong whenever they happen.

**Antithesis angle:** Two Pi sessions (or a session and a terminal) start `/feedback triage` with arbitrary offsets. The scripted model and fake `gh` keep it offline.

**Instrumentation:** None exists. Workload-observable from the fake `gh` log (two `pr create` calls naming the same group) and trace `run.json` files.

**Existing local check:** none.

**Next local test:** A local vitest that starts two `runTriage` calls against one ledger can show the overlap deterministically. Antithesis explores the offsets.

## Open Questions

- Is running two triages at once supported, or is it a documented user error? `(needs human input)`

### Investigation Log

#### Is concurrent triage supported?

- Examined: `README.md:117-134`, `triage-run.ts`, `triage-cli.ts`, `toggle.ts:120-154`.
- Found: no lock, and no statement either way. The README describes one run at a time.
- Not found: any guard or warning.
- Conclusion: `(needs human input)`. If it isn't supported, drop this property or turn it into a request for a guard.
