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

## Open Questions

- Should a later run or `triage sync` sweep worktrees and branches left by a SIGKILLed run? `(needs human input)`
- Does Pi kill a `pi.exec` child when the session shuts down during `/feedback triage`? `(partial: pi.exec docs cover timeout and abort, and index.ts passes no signal; the shutdown path wasn't traced)`

### Investigation Log

#### Sweeping leftovers after SIGKILL

- Examined: `triage-run.ts`, `triage-cli.ts`, `triage-sync.ts`, `README.md:117-134`.
- Found: no code runs `git worktree prune` or deletes `feedback-triage/*` branches outside `closeWorkspace`.
- Not found: any statement on recovery after a hard kill.
- Conclusion: `(needs human input)`. The answer decides whether SIGKILL belongs in the invariant.

#### Pi exec children at shutdown

- Examined: `node_modules/@earendil-works/pi-coding-agent/docs/extensions.md` (`pi.exec`: "`signal` and `timeout` terminate the command… A command that ignores SIGTERM gets SIGKILL after 5 seconds"), `index.ts:44-52`, and the Pi 1.10.0 bundle (`killTrackedDetachedChildren` runs at shutdown for tracked detached children).
- Found: `/feedback triage` passes only `timeout`, so a 90-minute run that overruns gets SIGTERM, which leaves the worktree behind.
- Not found: whether `pi.exec` children are tracked and killed when the session ends.
- Conclusion: `(partial)`.
