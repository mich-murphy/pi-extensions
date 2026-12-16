---
sut_path: /Users/michael/dev/pi-extensions
commit: 308812a05721ba8516d3e9a3148a857a549bfc4b
updated: 2026-12-16
external_references: null
---

# Pi extension property catalog

These are hypotheses, not run results. P1 means lost work, wrong context or stalled progress; P2 means a narrower incorrect result or an exercise prerequisite. Each slug is a unique proposed assertion message. The two Unicode checks are local Hegel checks only; Always specifies their semantics, not a recommendation to run them in a hosted deployment. “Existing” identifies adjacent local checks, not verified SDK coverage. “New” marks the implementation targets of this pass. See [verification and the six resolved fault reports](evaluation/synthesis.md#resolution-verification) for results and limits.

## Assumptions

Use synthetic inputs and the [local topology](deployment-topology.md). Source paths in evidence are under `packages/`. Semantics follow [Antithesis assertions](https://antithesis.com/docs/product/writing_tests/assertions/): require nonempty observations for Always, a meaningful witness for Sometimes and an executed location for Reachable.

## Open Questions

Scope answer for the 2026-12-16 pass, verbatim: "start, no other documents". So no external references were consulted. The original torn-row question was resolved for pre-existing tails by the [append fix](../../faults/feedback-recorded-means-readable.md). No hosted run assumed.

Human decisions needed for pi-feedback (each is backed by an investigation log in its evidence file):

- ~~Does "a session that started after that verdict" mean Pi's session creation or the session's first ledger row?~~ Answered: "session creation"; fixed in `872655ff`. (`feedback-suppression-holds-until-later-session`, `feedback-compaction-keeps-triage-choice`)
- ~~Is `ownerDir` covered by compaction's "the queue's counts don't change"?~~ Answered by the 2026-12-16 brief: "Compaction must not change ownerDir"; fixed in `aa845b16`. (`feedback-compaction-preserves-queue`)
- ~~Should a later run sweep worktrees and branches left by a killed triage?~~ Answered: "yes"; fixed in `a36aca39`. (`feedback-triage-cleans-workspace`)
- ~~Are two concurrent triage runs supported?~~ Answered: "no" (runs and syncs); refused by a lock in `a36aca39`. (`feedback-triage-one-run-per-group`, `feedback-sync-resolves-once`)
- Is double counting after a late write failure acceptable? (`feedback-call-counts-exactly-once`)
- Should a user report link a failure whose signal write was still in flight? (`feedback-user-report-links-prior-failures`)
- ~~Should the redactor also match a token after a literal `\n` or `\t` escape in raw text, such as a JSON string pasted into an error?~~ Answered: "yes"; fixed in `464dde83`. (`feedback-triage-evidence-fenced`)

## Persistence and coordination

Check what survives reopening, replay, ownership changes and partial updates.

### feedback-recorded-means-readable

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | A recorded report can be read exactly once after reopening, and resubmission is a duplicate. |
| Invariant | **Always** — check each acknowledged key against a fresh ledger and a second registration. |
| Antithesis angle | Interrupt a preceding JSONL write at different byte offsets, with and without a final newline. |
| Why it matters | A success note could mask a lost report. |
| [Evidence](properties/feedback-recorded-means-readable.md) | new · `packages/pi-feedback/test/feedback-properties.test.ts` |

**Open Questions:** None for pre-existing torn rows. A simultaneous short write by another process is outside this check.

### peers-repair-resumes

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | Reviewed resume of a valid journal reaches the same two replacement records before reconnect, without acquisition or config changes. |
| Invariant | **Always** — require successful Apply with zero acquisitions and a reconnect for every cut; at callback entry verify both records and digests, journal absence and unchanged configuration bytes. |
| Antithesis angle | Restart after journal creation, metadata rename or installed-record rename; allow a quiet apply. |
| Why it matters | A half-updated installation can strand the next launch. |
| [Evidence](properties/peers-repair-resumes.md) | native expansion · `packages/pi-peers/test/onboarding-repair.test.ts` |

**Open Questions:** None.

### peers-uncertain-send

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | After a possible write with lost response, later refusal alone must not turn an unknown outcome into definite non-admission. |
| Invariant | **Always** — classify every terminal reply using whether any prior write could have arrived. |
| Antithesis angle | Lose the reply, reconnect, then refuse or acknowledge a retry. |
| Why it matters | False certainty encourages duplicate sends. |
| [Evidence](properties/peers-uncertain-send.md) | existing · `packages/pi-peers/test/adapter-send-properties.test.ts` |

**Open Questions:** None.

### peers-waiter-released

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | An installed inbox waiter resolves to the first eligible event and leaves its slot available to a new wait. |
| Invariant | **Always** — compare each result and successor registration with ordered mail, abort, timeout and disconnect events. |
| Antithesis angle | Deliver mail just before abort; reverse the order, drain mail and reconnect. |
| Why it matters | A stale slot leaves the agent unable to wait again. |
| [Evidence](properties/peers-waiter-released.md) | existing · `packages/pi-peers/test/adapter-inbox-properties.test.ts` |

**Open Questions:** None.

### skills-reject-unreadable-state

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | An update against malformed or newer current settings must fail without changing the file or falling back to legacy data. |
| Invariant | **Always** — require the expected typed rejection and unchanged file bytes on every attempted update. |
| Antithesis angle | Leave a valid legacy file beside a damaged current one; try default and explicit overrides. |
| Why it matters | Fallback can silently discard newer preferences. |
| [Evidence](properties/skills-reject-unreadable-state.md) | existing · `packages/pi-skills/test/state-properties.test.ts` |

**Open Questions:** None.

### skills-registry-ownership

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety |
| Property | Late unregistration of an old policy must not remove the replacement for that session ID. |
| Invariant | **Always** — resolve the current policy after every owner change and compare its match result to the latest owner. |
| Antithesis angle | Register twice then deliver shutdown out of order. |
| Why it matters | A child may lose its parent’s current preferences. |
| [Evidence](properties/skills-registry-ownership.md) | existing · `packages/pi-skills/test/subagent-properties.test.ts` |

**Open Questions:** None.

### feedback-replay-idempotent

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety |
| Property | Permuting ledgers or copying identical event IDs must leave the ordered group projection unchanged. |
| Invariant | **Always** — compare complete group values for the original and merged histories. |
| Antithesis angle | Replay copied records around a resolution and a recurrence. |
| Why it matters | Duplicate signals can distort the work queue. |
| [Evidence](properties/feedback-replay-idempotent.md) | existing · `packages/pi-feedback/test/queue-properties.test.ts` |

**Open Questions:** None.

## Turn lifecycle

Distinguish an accepted answer, a scheduled retry and work that is still active.

### claude-first-result-wins

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | With no caller cancellation or prior capture error, after cleanup settles the first accepted SDK result determines the terminal outcome exactly once and no suffix is consumed. |
| Invariant | **Always** — compare every observed outcome, close count and consumed prefix with the synthetic producer. |
| Antithesis angle | Delay or reject iterator return after success or a typed failure. Release the gate before requiring completion. |
| Why it matters | Late cleanup can replace an accepted answer or trigger another turn. |
| [Evidence](properties/claude-first-result-wins.md) | new · `packages/pi-claude/test/provider-boundary.test.ts` |

**Open Questions:** None.

### retry-respects-deadline

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | A settled transient wait must not trigger after the original window, including when Pi was busy at the due time. |
| Invariant | **Always** — check marker count and removal of the pending wait on each tick against the first-failure deadline. |
| Antithesis angle | Move wall time across due, exact expiry and one millisecond beyond while changing idle state. |
| Why it matters | Unwanted retries can interrupt new work. |
| [Evidence](properties/retry-respects-deadline.md) | existing · `packages/pi-retry/test/transient-properties.test.ts` |

**Open Questions:** None.

### retry-resumes-when-idle

| Field | Check |
| --- | --- |
| Priority / type | P1 · Liveness |
| Property | A due, settled wait that was busy can produce one retry marker on the first eligible idle tick. |
| Invariant | **Sometimes** — witness a busy due tick followed by exactly one trigger with its timer cleared. |
| Antithesis angle | Hold busy until due, settle, then allow an idle check before expiry without cancellation. |
| Why it matters | A stuck widget can leave the session stalled. |
| [Evidence](properties/retry-resumes-when-idle.md) | existing · `packages/pi-retry/test/retry-lifecycle-properties.test.ts` |

**Open Questions:** None.

### coffee-late-child-ignored

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety |
| Property | A stopped child’s delayed exit must neither release nor restart a newer active hold. |
| Invariant | **Always** — compare live child identity and stop counts after each delayed notice. |
| Antithesis angle | Turn off then on while busy, then deliver the old child’s notice. |
| Why it matters | Wrong ownership can let the machine sleep during work. |
| [Evidence](properties/coffee-late-child-ignored.md) | existing · `packages/pi-coffee/test/lifecycle-properties.test.ts` |

**Open Questions:** None.

## History and display

Check what the model and the terminal actually receive, not just internal state.

### history-branch-isolation

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | After a partial warm-up and branch switch, search and read must agree with a cold index of only the active branch. |
| Invariant | **Always** — compare returned IDs, text and compaction flags with a fresh branch copy and a naive scan. |
| Antithesis angle | Interrupt warming, fork from a shared ancestor, then alternate reads and searches. |
| Why it matters | A stale hit gives the model context from a discarded branch. |
| [Evidence](properties/history-branch-isolation.md) | existing · `packages/pi-search/test/history-properties.test.ts` |

**Open Questions:** None.

### history-unicode-clipping

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | Well-formed session text must remain well-formed in search excerpts, linked previews, read parts and aggregate output. |
| Invariant | **Always** — check every returned text field for unpaired surrogates and verify the source hit or part is present. |
| Antithesis angle | Place non-BMP characters across left and right clip boundaries and vary rank, neighboring parts and call direction. |
| Why it matters | A damaged scalar can reach the model or differ after UTF-8 transport. |
| [Evidence](properties/history-unicode-clipping.md) | new · `packages/pi-search/test/search-output-properties.test.ts` |

**Open Questions:** None.

### history-unicode-regex-counts

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety |
| Property | A Unicode zero-width query must rank parts by actual match count up to the cap, breaking equal counts by newer entry. |
| Invariant | **Always** — compare ordered IDs and scores with native matchAll on each original message. |
| Antithesis angle | Alternate supplementary and BMP text with equal scalar counts; repeat after warming. |
| Why it matters | A repeated empty match can promote a less relevant hit. |
| [Evidence](properties/history-unicode-regex-counts.md) | new · `packages/pi-search/test/history-properties.test.ts` |

**Open Questions:** None.

### scrollback-reply-continuity

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety |
| Property | Consecutive visible reply markers must form a contiguous slice of the fixture’s reply sequence across scrolling and resizing. |
| Invariant | **Always** — compare every adjacent marker with the next ID in fixture order, ignoring wrapped continuation rows. |
| Antithesis angle | Interleave line, page and end jumps with narrow and wide redraws. |
| Why it matters | A correct sticky label can still conceal omitted or repeated answer lines. |
| [Evidence](properties/scrollback-reply-continuity.md) | new · `packages/pi-scrollback/test/bombadil/scroll.bombadil.ts` |

**Open Questions:** None.

### scrollback-owner-crossing

| Field | Check |
| --- | --- |
| Priority / type | P2 · Reachability |
| Property | The guide reaches a wrapped prompt, crosses its ownership boundary in both directions and restores the live view. |
| Invariant | **Reachable** — mark completion only at the final guided phase after the narrow and wide transitions. |
| Antithesis angle | Reflow the multiline final prompt while moving between replies 11 and 12. |
| Why it matters | Without the crossing, owner checks may never exercise a change of prompt. |
| [Evidence](properties/scrollback-owner-crossing.md) | existing · `packages/pi-scrollback/test/bombadil/scroll.bombadil.ts` |

**Open Questions:** None.

### vim-pending-resize

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety |
| Property | Resolving a pending edit after a resize must produce the same draft and mode as the no-resize sequence. |
| Invariant | **Always** — compare paired snapshots for every guided prefix and suffix. |
| Antithesis angle | Resize between operator and motion or cancellation while the editor is active. |
| Why it matters | A dropped operator can change or submit unintended text. |
| [Evidence](properties/vim-pending-resize.md) | existing · `packages/pi-vim/test/bombadil/vim.bombadil.ts` |

**Open Questions:** None.

## Feedback ledger, triage and footer (2026-12-16)

These properties cover pi-feedback code added since `a0f95ca6`: compaction (#564, #576), links and call counts (#565), `/feedback <reason>` (#569), report areas (#570), installed owners (#573), the triage pipeline (#571, #578) and the footer (#574). Each table adds two rows. **Local check** names the existing test that comes closest; each was confirmed by reading the test. **Next test** recommends Hegel, Bombadil or Antithesis only. All assertions are proposed workload assertions unless the evidence file names a SUT-side point. None exist yet (see [existing assertions](existing-assertions.md)). Probe results come from offline scripts that used temporary ledgers. They aren't committed tests.

Candidates from the delegating agent that were merged or refined:

- "Compaction never changes queue projection/counts, including with concurrent appends": split. The pure projection check is `feedback-compaction-preserves-queue`; the concurrent part is `feedback-compaction-row-exactly-once`.
- "A reader never sees one row ID twice": merged into `feedback-compaction-row-exactly-once`. `readLedger` and `compact.ts` keep only the first row per ID, so it holds by construction. The disk does hold duplicate lines, as the probe showed.
- "A row appended during compaction appears exactly once afterwards": refined to *once in `readLedger` output, after a final compaction*. On disk it can appear twice until then.
- "`resolve` written only after the PR is merged": merged into `feedback-sync-resolves-once`. The merge check itself is correct; the defect is a second resolve.
- "No UI call after shutdown": merged into `feedback-footer-latest-wins`, which uses the same sequence mechanism.
- No candidate was dropped outright.

### feedback-compaction-keeps-triage-choice

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. Automatic daily compaction can re-run a model on a judged group or open a second PR, but only once owner-run triage has judged it. Lowered from P1 on 2026-12-17 ([coverage balance](evaluation/coverage-balance.md#pi-feedback-pass-2026-12-16)). |
| Property | Compaction never changes which group triage would pick, or whether a group is suppressed. |
| Invariant | **Always**: compare `selectCandidate` for the whole ledger and for each group before and after a forced compaction. Always, because any change is wrong. |
| Antithesis angle | Deterministic once a session's only pre-verdict rows are old excluded signals. Runs with the compaction cluster. |
| Why it matters | The probe lifted a `cannot-reproduce` suppression: a dropped excluded row re-dated its session to after the verdict. |
| [Evidence](properties/feedback-compaction-keeps-triage-choice.md) | new |
| Local check | `packages/pi-feedback/test/compact-properties.test.ts` › "ledger compaction properties" › "never changes which group triage picks, or whether a group is suppressed, before or after later rows" (Hegel, 500 cases). Failed on `072dd237`; the defect is fixed in `aa845b16`. Since `872655ff` it also draws UUIDv7 sessions, whose first row compaction may now drop (reach label "dropped old excluded row started a UUIDv7 session"). |
| Next test | Done locally (Hegel). Antithesis only with the compaction cluster. |

**Open Questions:**

- Should session start come from Pi's session identity or from the first ledger row? `(needs human input)`

### feedback-compaction-row-exactly-once

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety. This is the retention design's central claim, and losing a row loses a report. |
| Property | Every acknowledged row survives any overlap of appenders and compactors, and appears once in reads after a final compaction, with no staged file left. |
| Invariant | **Always** at quiescence, checked with ID sets and staged-file listing. **Sometimes** (`feedback-compaction-duplicate-copy-written`) shows the retry path wrote a second copy on disk. |
| Antithesis angle | Pause between `rename` and `readFile`, and between `write` and `isLive`. Two compactors claim one after the other. |
| Why it matters | 15 probe rounds with 2 compactors and 4 appenders: 0 lost, duplicate lines on disk every round. |
| [Evidence](properties/feedback-compaction-row-exactly-once.md) | new |
| Local check | `compact.test.ts` › "keeps rows appended while the ledger is being compacted" (one compactor, in-process); `ledger-process.test.ts` › "preserves whole rows from independent concurrent POSIX writers" (no compactor). |
| Next test | Antithesis; a local multi-process smoke test first. |

**Open Questions:** None.

### feedback-read-during-compaction-complete

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety. Duplicate detection, triage selection and sync all trust one read. |
| Property | A read overlapping compaction contains every row acknowledged before it began. |
| Invariant | **Always** on each read. SUT **Sometimes** markers for a retried read and for exhausted retries, both missing. |
| Antithesis angle | Five identity changes within one read, or inode reuse across a full move cycle on Linux. |
| Why it matters | A miss writes duplicate reports or resolves. 573 overlapping reads on APFS missed nothing. |
| [Evidence](properties/feedback-read-during-compaction-complete.md) | new |
| Local check | none (the existing read tests use static staged states) |
| Next test | Antithesis only |

**Open Questions:**

- Can the `dev:ino` snapshot repeat across a full move cycle on the target filesystem? `(partial: string comparison only; no miss on APFS; Linux untested)`

### feedback-compaction-crash-recovers

| Field | Check |
| --- | --- |
| Priority / type | P1 · Safety. Compaction rewrites the only copy of the feedback history. |
| Property | A compactor killed at any step loses no row, and a later compaction reclaims its staged file. |
| Invariant | **Always**: complete reads after the kill and after reclaim. **Sometimes** (`feedback-compaction-orphan-reclaimed`) shows the reclaim branch ran. |
| Antithesis angle | SIGKILL a child compactor at an SDK-drawn time; clock jitter moves `stagedAt` relative to `ORPHAN_AGE`. |
| Why it matters | The README promises recovery. An unguarded ENOENT shows up as a compaction failure when a staged file is claimed twice. |
| [Evidence](properties/feedback-compaction-crash-recovers.md) | new |
| Local check | `compact.test.ts` › "reads and later compacts a staged file left by an interrupted compaction" (seeded, not killed) |
| Next test | Antithesis only |

**Open Questions:** None.

### feedback-sync-resolves-once

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. An extra resolve hides a regression and erases the before-fix rate; only `triage sync`, which the owner runs, writes it. Lowered from P1 on 2026-12-17 ([coverage balance](evaluation/coverage-balance.md#pi-feedback-pass-2026-12-16)). |
| Property | Each merged triage PR yields exactly one `resolve`, naming its merge commit, and an unmerged one yields none. |
| Invariant | **Always**: count `resolve` rows per `pr-opened` row against fake `gh` answers. Always, because a second or premature resolve is wrong whenever it appears. |
| Antithesis angle | Concurrent syncs with `gh` latency; clock stepped back after the triage row. |
| Why it matters | Probes: 2 concurrent syncs wrote 2 resolves; a future-stamped row was resolved on every sync and turned a reopened group back to resolved with 0 records. |
| [Evidence](properties/feedback-sync-resolves-once.md) | new |
| Local check | `packages/pi-feedback/test/triage-sync.test.ts` › "triage sync" › "resolves a future-dated pull request row once, so a later recurrence stays reopened", "a second sync while one runs in the same process is refused, and one resolve is written", "a resolve already naming the merge commit counts as resolved, whenever it was written", "a recurrence fixed by a second pull request resolves again with the new merge commit", and "%s resolves nothing" for open, closed, commit-less, failed and truncated `gh` views. The first three failed on `072dd237`; fixed in `aa845b16` for in-process syncs. Syncs in separate processes are refused by the triage lock since `a36aca39` (user: "no"); `packages/pi-feedback/test/triage-e2e.test.ts` › "a second run or sync while one holds the lock is refused and changes nothing". |
| Next test | Antithesis for clock skew and lock races between processes. |

**Open Questions:** None.

### feedback-triage-cleans-workspace

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. Leaked worktrees and branches accumulate in the user's repository; only owner-run triage creates them, and the next run sweeps them. Lowered from P1 on 2026-12-17 ([coverage balance](evaluation/coverage-balance.md#pi-feedback-pass-2026-12-16)). |
| Property | A triage run that returns, throws, times out or gets SIGTERM leaves no worktree, local `feedback-triage/*` branch or temp dir. |
| Invariant | **Always** after the run and its children exit. **Sometimes** (`feedback-triage-stopped-mid-run`) shows a stop fell between opening the workspace and writing the row. |
| Antithesis angle | Stop at an SDK-drawn time; `git` shim faults before the `try`. |
| Why it matters | The probe confirmed Node runs no `finally` on SIGTERM, and `pi.exec` sends SIGTERM on timeout. `openWorkspace` also runs outside the `try`. |
| [Evidence](properties/feedback-triage-cleans-workspace.md) | new |
| Local check | `packages/pi-feedback/test/triage-e2e.test.ts` › "triage pipeline, offline" › "a worktree that can't be added leaves no worktree, branch or temp dir", "a node_modules link that can't be made leaves no worktree, branch or temp dir", "a step that fails after the worktree opens still removes it, its branch and temp dir". The first two failed on `072dd237`; fixed in `aa845b16`. Since `a36aca39` (user: "yes"): "a run killed with SIGTERM leaves its workspace, and the next run removes it and proceeds", "a workspace record whose worktree or branch is already gone is removed without error", and "a sweep leaves a live run recorded under another ledger alone". The sweep covers only this ledger's `workspace.json` records, because branches and `/tmp` are shared with runs under other agent dirs. |
| Next test | Antithesis for arbitrary stop points, including SIGKILL, followed by the next run's sweep. |

**Open Questions:**

- ~~Should a later run sweep leftovers from a SIGKILLed run?~~ Answered: "yes"; done in `a36aca39`.
- Does Pi kill a `pi.exec` child when the session ends? `(partial: timeout and abort documented; no signal passed; shutdown path not traced)`

### feedback-compaction-preserves-queue

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. It narrows the README's own claim; counts are mostly protected already. |
| Property | Every `deriveGroups` field except `excluded` is unchanged by compaction. |
| Invariant | **Always**: compare the projection field by field before and after. |
| Antithesis angle | None beyond input generation; pairs with the concurrent oracle. |
| Why it matters | The probe changed `ownerDir` from `/Y` to `/X`, and triage evidence uses it as `installDir`. |
| [Evidence](properties/feedback-compaction-preserves-queue.md) | new |
| Local check | `packages/pi-feedback/test/compact-properties.test.ts` › "ledger compaction properties" › "leaves every deriveGroups field except excluded unchanged, before or after later rows" (Hegel, 500 cases, compares the whole projection including `ownerDir`). Failed on `072dd237`; the `ownerDir` defect is fixed in `aa845b16`. |
| Next test | Done locally (Hegel). |

**Open Questions:**

- Is `ownerDir` covered by "the queue's counts don't change"? (answered: "Compaction must not change ownerDir"; fixed in `aa845b16`)

### feedback-triage-one-run-per-group

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. Costs a duplicate model run and PR; needs two triggers at once. |
| Property | At most one triage command (run or sync) is in progress per ledger; a second concurrent one is refused and changes nothing. |
| Invariant | **Always**: no two traces or `pr create` calls for one group overlap, and a refused command leaves the ledger, git state and `gh` log unchanged. |
| Antithesis angle | Two sessions start `/feedback triage` with arbitrary offsets inside a multi-minute window. |
| Why it matters | Before `a36aca39` no lock or "running" row existed; selection used a ledger read taken at the start. |
| [Evidence](properties/feedback-triage-one-run-per-group.md) | new |
| Local check | `packages/pi-feedback/test/triage-e2e.test.ts` › "triage pipeline, offline" › "a second run or sync while one holds the lock is refused and changes nothing" and "a lock left by a dead process is taken over and released" (both failed before `a36aca39`); `packages/pi-feedback/test/triage-cli.test.ts` › "refuses a run or sync while another live triage command holds the lock"; `packages/pi-feedback/test/triage-lock.test.ts` › "triage lock" (four tests, including two takers of a dead lock). |
| Next test | Antithesis for arbitrary start offsets and takeover races between processes. |

**Open Questions:**

- ~~Are concurrent triage runs supported?~~ Answered: "no"; refused by the lock in `a36aca39`.

### feedback-suppression-holds-until-later-session

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. Re-triage wastes work but doesn't corrupt data. |
| Property | A suppressing verdict keeps its group out until a record arrives from a session that started after the verdict. |
| Invariant | **Always**: the workload knows true session start times and checks `selectCandidate`. |
| Antithesis angle | A session whose first run spans the verdict; clocks from different processes. |
| Why it matters | Before `872655ff` code dated sessions by their first ledger row, so a long first run lifted the suppression early (code reading). |
| [Evidence](properties/feedback-suppression-holds-until-later-session.md) | new |
| Local check | `packages/pi-feedback/test/triage-properties.test.ts` › "triage properties" › "a suppressing verdict holds until a record of the group comes from a session created after it: a UUIDv7 ID's time, or else the session's first ledger row" (Hegel, 2000 cases; UUIDv7 IDs created before a delayed first row). `packages/pi-feedback/test/triage.test.ts` › "selectCandidate" › "a session dates from the time in its UUIDv7 ID, not its first ledger row" and "an ID that isn't a UUIDv7 dates its session from its first ledger row". The first two failed before `872655ff` (user: "session creation"). |
| Next test | Antithesis for cross-process clocks. |

**Open Questions:**

- Is "started" Pi's session creation or the first ledger row? `(needs human input)`

### feedback-call-counts-exactly-once

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. Skews rates; needs a failure after the write. |
| Property | Settled `calls` rows sum to exactly the counted calls and failures per session and tool. |
| Invariant | **Always** at quiescence, excluding runs the workload killed before `agent_end`. |
| Antithesis angle | Failure after the bytes land: compactors cycling past 10 attempts, or a `stat`/`close` error. The retry gets a new ID. |
| Why it matters | The README promises counts are kept after a failed write, but doesn't promise they're written only once. |
| [Evidence](properties/feedback-call-counts-exactly-once.md) | new |
| Local check | `links.test.ts` › "writes each count once across agent_end and session_shutdown" (no failed write) |
| Next test | Antithesis; Hegel covers only the failure before the write. |

**Open Questions:**

- Is double counting after a late failure acceptable? `(needs human input)`

### feedback-user-report-links-prior-failures

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. A wrong link lands a user's complaint in the wrong group. |
| Property | A user report links every failed call of its run delivered before the command, and none from another run. |
| Invariant | **Always**: compare `toolCallIds` with the delivered event schedule. |
| Antithesis angle | Command delivered while a signal append is in flight, or while a `before_agent_start` waits behind the report queue. |
| Why it matters | Commands run mid-stream; `runFailures` is filled only after the append and cleared when a run starts. |
| [Evidence](properties/feedback-user-report-links-prior-failures.md) | new |
| Local check | `packages/pi-feedback/test/user-report-properties.test.ts` › "`/feedback <reason>`" › "links every failure of the current run whose signal was written before the report, and none from an earlier run or another session, even with appends in flight" (Hegel, 500 cases). It allows an in-flight failure to be linked or not, pending the open question. |
| Next test | Done locally (Hegel); Antithesis for real scheduling. |

**Open Questions:**

- Should an in-flight signal be linked? `(needs human input)`

### feedback-footer-latest-wins

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. A visible but cosmetic state. |
| Property | The status and the `/feedback` note reflect the last refresh started, and no status call follows shutdown. |
| Invariant | **Always** after reads settle. |
| Antithesis angle | Reader latency and failure order across overlapping refresh triggers. |
| Why it matters | Probe: a stale failed read left "Reading it for the footer failed: EACCES" after a newer read succeeded. |
| [Evidence](properties/feedback-footer-latest-wins.md) | new |
| Local check | `packages/pi-feedback/test/footer-properties.test.ts` › "footer status" › "and the /feedback note follow the last refresh started, whatever order its reads settle in, and nothing sets the status after shutdown" (Hegel, 1000 cases). Failed on `072dd237`; fixed in `aa845b16`. |
| Next test | Done locally (Hegel). |

**Open Questions:** None.

### feedback-footer-matches-selection

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. The user relies on it to know when to triage. |
| Property | After each documented trigger, the footer shows `feedback ●` exactly when recording is on, the UI is present and triage would pick a group. |
| Invariant | **Always** against the ledger as of the trigger. |
| Antithesis angle | Small; another process writing between triggers is allowed to leave it stale. |
| Why it matters | The rendered footer has no check; the existing test stubs the reader. |
| [Evidence](properties/feedback-footer-matches-selection.md) | new · `packages/pi-feedback/test/bombadil/feedback.bombadil.ts` |
| Local check | `feedback.bombadil.ts` › `footerMatchesSelection`, `noDotWhileRecordingOff` (real TUI, real ledger, `npm run test:bombadil:feedback`); `footer-properties.test.ts` › "is `feedback ●` exactly when recording is on and triage would pick a group" |
| Next test | Antithesis, for writers between triggers |

**Open Questions:** None.

### feedback-linked-report-not-record

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. Pure rule, already partly generated. |
| Property | Linked model and user reports never add to `records`, including a report that links two groups. |
| Invariant | **Always** on `deriveGroups` with and without links. |
| Antithesis angle | Only through unreadable linked signals, which the read and compaction properties cover. |
| Why it matters | Inflated records would make groups ready early. |
| [Evidence](properties/feedback-linked-report-not-record.md) | new |
| Local check | `packages/pi-feedback/test/links-properties.test.ts` › "linked report properties" › "linked model and user reports never add to any group's records, sessions or status, and are listed in every group they link to until it is resolved, including a report that links two groups" (Hegel, 1000 cases). |
| Next test | Done locally (Hegel). |

**Open Questions:** None.

### feedback-triage-gives-up-after-three

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. Bounds the model's attempts; mostly deterministic. |
| Property | No verdict is accepted after three invalid `triage_verdict` results. |
| Invariant | **Always** on the folded state and the written `triage` row. |
| Antithesis angle | Low: the abort races a fourth call, whose effects are discarded with the worktree. |
| Why it matters | A late verdict could open a PR from a confused run. |
| [Evidence](properties/feedback-triage-gives-up-after-three.md) | new |
| Local check | `packages/pi-feedback/test/triage-properties.test.ts` › "triage properties" › "the stream fold keeps the first valid verdict, sums usage, and accepts nothing after three invalid verdicts" (Hegel, 2000 cases, reference fold). |
| Next test | Done locally (Hegel). |

**Open Questions:** None.

### feedback-area-reregisters-on-change

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. Costs prompt-cache misses, not correctness. |
| Property | The feedback tool is re-registered for areas exactly when the computed list changes, and every registration carries the current enum. |
| Invariant | **Always**: registration count against a reference over generated registry sequences. |
| Antithesis angle | Low; synchronous within Pi's event loop. |
| Why it matters | The README cites the cache cost as the reason for the rule. |
| [Evidence](properties/feedback-area-reregisters-on-change.md) | new |
| Local check | `packages/pi-feedback/test/report-areas.test.ts` › "report areas" › "re-registers the tool exactly when the computed areas change, always with the current enum and exposure" (Hegel, 1000 cases, additions and removals). |
| Next test | Done locally (Hegel). |

**Open Questions:** None.

### feedback-triage-evidence-fenced

| Field | Check |
| --- | --- |
| Priority / type | P2 · Safety. Security boundary for a model with write access; the redactor is tested already. |
| Property | The rendered triage prompt has exactly one closing `</data>`, its JSON round-trips, and no secret the redactor recognises appears. |
| Invariant | **Always** on every rendered prompt. |
| Antithesis angle | None. |
| Why it matters | Ledger and session text is written by models and tools, and goes to a model that can push. |
| [Evidence](properties/feedback-triage-evidence-fenced.md) | new (evaluation gap fill) |
| Local check | `packages/pi-feedback/test/triage-properties.test.ts` › "triage properties" › "the rendered prompt has one closing </data>, its JSON round-trips, and the template around it is unchanged" and "no secret the redactor recognises in a ledger row or session excerpt reaches the rendered prompt"; `packages/pi-feedback/test/triage-cli.test.ts` › "gatherEvidence" › "redacts a token in a tool argument that follows a newline or tab" and "redacts a token used as a tool argument's key, after a newline and when nested". The redaction tests failed on `072dd237` (tool arguments were redacted after JSON escaping); fixed in `aa845b16`. Secrets used as argument keys leaked too; fixed in `4f058025`. Tokens after a literal `\n`, `\r` or `\t` in raw text: `packages/pi-feedback/test/redact.test.ts` › "removes a token after a literal \n in raw text" (and `\r`, `\t`) and `packages/pi-feedback/test/redact-properties.test.ts` › "redact tokens after an escape" › "a token after a literal \n, \r or \t, or after a real newline or tab, is redacted"; failed before `464dde83` (user: "yes"). |
| Next test | Done locally (Hegel). |

**Open Questions:**

- Should the redactor match a token after a literal `\n` or `\t` escape in raw text? `(needs human input)`

### feedback-triage-cycle-completes

| Field | Check |
| --- | --- |
| Priority / type | P2 · Liveness. A witness that keeps the triage safety checks from passing vacuously. |
| Property | Some timeline takes one group from ready through a PR, one resolve and a later regression. |
| Invariant | **Sometimes**: the full sequence is observed under faults. Sometimes, because it is a state to reach, not an invariant. |
| Antithesis angle | Faults between steps; quiet period before sync. |
| Why it matters | Every other triage property is safety-only. |
| [Evidence](properties/feedback-triage-cycle-completes.md) | new (evaluation gap fill) |
| Local check | `triage-e2e.test.ts` › "a fix that passes the gate is pushed, opened as a PR, and resolved once merged" (no regression step) |
| Next test | Antithesis |

**Open Questions:** None.
