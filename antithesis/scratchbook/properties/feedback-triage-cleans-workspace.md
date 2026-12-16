# feedback-triage-cleans-workspace

**Source:** `pi-feedback/triage-run.ts:172-197` (`openWorkspace`), `triage-run.ts:199-203` (`closeWorkspace`), `triage-run.ts:480-507` (`runTriage`: `openWorkspace` at line 495 runs before the `try` at 498), `pi-feedback/triage-exec.ts:13-50` (`run`, `killSignal: "SIGTERM"`), `pi-feedback/index.ts:16` and `:44-52` (`/feedback triage` runs the CLI through `pi.exec` with a 90-minute timeout). Found by the failure-recovery and lifecycle passes.

**Claim under test:** `README.md:122` and `:128`: the run adds a worktree on a new `feedback-triage/<group>-<run>` branch, and finally "appends a `triage` row to the ledger and removes the worktree".

**Paths that leave state behind:**

| Stop | What remains | Why |
| --- | --- | --- |
| `git worktree add` fails (`:188`) | empty `pi-feedback-triage-*` temp dir, trace dir | before the `try` |
| `symlink` of `node_modules` fails (`:193`) | worktree, local branch, temp dir | before the `try` |
| Exception in `triageIn` (gates, `gh`, `appendEvent`) | nothing; `finally` runs `closeWorkspace` | covered |
| SIGTERM from `pi.exec` timeout or abort | worktree, branch, temp dir, possibly the model's Pi child | Node installs no SIGTERM handler, so `finally` doesn't run |
| SIGKILL, power loss | as above | no recovery code: no `git worktree prune`, no sweep of old `feedback-triage/*` branches |

**Observation (offline probe):** A Node process awaiting a 5-second timer inside `try … finally` was sent SIGTERM after 0.5 s. It exited with 143 and the `finally` block didn't run.

**Not a leak:** `closeWorkspace` uses `run`, which doesn't throw on a non-zero exit, so a failing `worktree remove` still reaches `branch -D` and `rm`. A `pr-opened` run deliberately leaves the pushed remote branch, which the pull request needs.

**Invariant:** **Always** (`feedback-triage-cleans-workspace`). After a triage process stops by returning, throwing, timing out or receiving SIGTERM, and the workload has waited for its children to exit, the repository has no worktree under `pi-feedback-triage-*`, no local `feedback-triage/*` branch, and no such temp dir. SIGKILL is out of scope unless the owner wants the next run to sweep leftovers (see Open Questions). Add **Sometimes** (`feedback-triage-stopped-mid-run`): the workload stopped a run after `openWorkspace` and before the `triage` row. This confirms the dangerous window was reached.

**Antithesis angle:** The workload stops the CLI at a time drawn from the SDK, using an offline scripted model and fake `gh` (as in `triage-e2e.test.ts`). Fault injection on `git` (custom fault: a `git` shim that fails `worktree add` or a read-only `node_modules`) covers the pre-`try` paths.

**Instrumentation:** None exists. Workload-observable through `git worktree list` and `git for-each-ref`. An optional SUT-side **Reachable** at `triage-run.ts:505` (`feedback-triage-workspace-closed`) would confirm the normal path ran. It is missing.

**Existing local check:** `packages/pi-feedback/test/triage-e2e.test.ts` › "a fix that passes the gate is pushed, opened as a PR, and resolved once merged" asserts `git worktree list` has one line after a successful run. No test stops a run, fails `openWorkspace`, or checks local branches or the temp dir.

**Next local test:** A local vitest can cover SIGTERM and the two pre-`try` failures deterministically. Antithesis adds stops at arbitrary points.

## Local check (2026-12-16)

- Tests: `packages/pi-feedback/test/triage-e2e.test.ts` › "triage pipeline, offline" › "a worktree that can't be added leaves no worktree, branch or temp dir", "a node_modules link that can't be made leaves no worktree, branch or temp dir", "a step that fails after the worktree opens still removes it, its branch and temp dir". `TMPDIR` points into the test root so a leaked `pi-feedback-triage-*` dir is visible.
- Failing before: on `072dd237` a failed `worktree add` left the temp dir, and a failed `node_modules` symlink left a second worktree, the `feedback-triage/...` branch and the temp dir.
- Fix (`aa845b16`): `runTriage` makes the run ID, trace dir and temp dir first, then fetches, adds the worktree and links `node_modules` inside the `try`, so `closeWorkspace` always runs. `closeWorkspace` already tolerates a worktree or branch that doesn't exist.
- Passing after: all three, and the rest of `triage-e2e.test.ts`.
- Left open: SIGTERM and SIGKILL, and whether a later run should sweep leftovers (see Open Questions).

## Sweep after a killed run (2026-12-16)

- Decision, quoted from the user's annotation on "Should a later triage run clean up after a killed one?": "yes".
- Fix (`a36aca39`): `planWorkspace` (`triage-run.ts:175`) writes `workspace.json` (repo, worktree, branch) into the run's trace dir before the worktree exists. `closeWorkspace` (`triage-run.ts:222`) deletes the file only once the worktree, branch and temp dir are all gone. `runTriage` (`triage-run.ts:542`) takes the triage lock (see `feedback-triage-one-run-per-group`). Then `sweepKilledRuns` (`triage-sweep.ts:146`) reads every `workspace.json` left under this ledger's `harness-feedback/triage/`. For each, it removes the worktree, runs `git worktree prune`, deletes the branch and the temp dir, prints what it removed, and deletes the record. A record that doesn't name a `pi-feedback-triage-*/triage-*` worktree on a `feedback-triage/*` branch is left in place with a message. A failed git step keeps the record for the next run.
- Why the sweep is narrower than "every `feedback-triage/*` worktree and branch, and every `pi-feedback-triage-*` temp dir": every checkout of the repository shares its branches and worktree list, and `/tmp` is shared too. A run under another agent dir has its own ledger, so it has its own lock. That includes a test suite, the real-Pi proof, or another `PI_CODING_AGENT_DIR`. A broad sweep would force-remove that live run's worktree. The parent agreed: "sweep only this ledger's runs using the workspace.json records, plus `git worktree prune`". Leftovers from runs before `a36aca39` have no record and aren't swept.
- Failing before, passing after (`packages/pi-feedback/test/triage-e2e.test.ts` › "triage pipeline, offline"):
  - "a run killed with SIGTERM leaves its workspace, and the next run removes it and proceeds". A child process runs `runTriage` (`test/fixtures/run-triage.ts`). The scripted model waits when `PI_FEEDBACK_WAIT` is set, and the test sends SIGTERM. After that, one extra worktree, one `feedback-triage/*` branch and one temp dir remain. The next run takes over the lock, prints `removed worktree …` and `branch …`, records its verdict and leaves none. Before the change it failed (`expected 'Group: fc0ed2e59d4b …' to match /Took over the triage lock …/`).
  - "a workspace record whose worktree or branch is already gone is removed without error". One record names nothing that exists. Another names a branch whose worktree dir was deleted. Both records are removed, the branch is deleted, and the stale worktree entry is pruned. Before the change it failed: no `Swept run gone-run` line.
- Other-ledger guard, the parent's condition: "a sweep leaves a live run recorded under another ledger alone". A waiting run under a second agent dir keeps its worktree, branch and temp dir while a run on this ledger sweeps and finishes. The test passed before the sweep existed, as it should. It fails against a mutated sweep that also reads sibling agent dirs (`expected 'Swept run 22d85e64-…' not to contain 'Swept'`), so it does guard the narrower design.
- Still out of scope: a SIGKILL during the sweep itself leaves the record, and the next run retries it.

## Open Questions

- ~~Should a later run or `triage sync` sweep worktrees and branches left by a SIGKILLed run?~~ Answered: "yes" (a later triage run). Done in `a36aca39`. `triage sync` takes the lock but doesn't sweep, because it opens no worktree.
- Does Pi kill a `pi.exec` child when the session shuts down during `/feedback triage`? `(partial: pi.exec docs cover timeout and abort, and index.ts passes no signal; the shutdown path wasn't traced)`

### Investigation Log

#### Sweeping leftovers after SIGKILL

- Examined: `triage-run.ts`, `triage-cli.ts`, `triage-sync.ts`, `README.md:117-134`.
- Found: no code runs `git worktree prune` or deletes `feedback-triage/*` branches outside `closeWorkspace`.
- Not found: any statement on recovery after a hard kill.
- Conclusion: answered, "yes". The invariant can now include SIGKILL: after the next run, nothing recorded by this ledger remains.

#### Pi exec children at shutdown

- Examined: `node_modules/@earendil-works/pi-coding-agent/docs/extensions.md` (`pi.exec`: "`signal` and `timeout` terminate the command… A command that ignores SIGTERM gets SIGKILL after 5 seconds"), `index.ts:44-52`, and the Pi 1.10.0 bundle (`killTrackedDetachedChildren` runs at shutdown for tracked detached children).
- Found: `/feedback triage` passes only `timeout`, so a 90-minute run that overruns gets SIGTERM, which leaves the worktree behind.
- Not found: whether `pi.exec` children are tracked and killed when the session ends.
- Conclusion: `(partial)`.
