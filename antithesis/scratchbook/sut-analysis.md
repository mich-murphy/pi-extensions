---
sut_path: /Users/michael/dev/pi-extensions
commit: 308812a05721ba8516d3e9a3148a857a549bfc4b
updated: 2026-12-16
external_references: null
---

# Pi extensions: system under test

The unit of failure is usually a turn, an editor frame, or a local file update, not an entire service. This pass follows observable outcomes across those boundaries. Paths below are relative to `packages/`.

## Entry points and state

| Ingress | Path to observable state | Timing or partial failure to exercise |
| --- | --- | --- |
| Provider request | `pi-claude/index.ts` → `bridge.ts:createAgentSdkStream` → `sdk/runner.ts:querySteps` → Pi stream | Result races iterator cleanup, abort or an extra event. Compare terminal outcome, not process exit. |
| Failed turn | `pi-retry/retry.ts:registerRetry` consumes usage notices, settlement and idle ticks; custom entries hold preferences, not timers | A stale notice, branch change or busy check can coincide with expiry. Distinguish provider reset time from transient deadline. |
| Work and compaction | `pi-coffee/coffee-lifecycle.ts:registerCoffee` tracks child identity and check cancellation | An old process can exit after a successor starts. Only the Darwin branch spawns a process. |
| Peer tools | `pi-peers/index.ts` → `adapter/session.ts` → client/transport → Rust gateway. Inbox and waiter are distinct; setup repair uses two records and a journal. | Lost acknowledgments are not refusals. Reconnect, abort and delayed delivery compete. Cut setup after each durable file change. |
| Report or tool failure | `pi-feedback/feedback.ts` → `ledger.ts` JSONL → `queue.ts` groups. Reports chain on one registration's promise; signals have a separate hook. Compaction, triage and the footer are described [below](#pi-feedback-since-a0f95ca6). | An append can finish before a note fails. Another reader may discard a torn line. Do not assume cross-process serialization. |
| Resources and prompts | `pi-skills/index.ts` learns session identity, filters prompts and handles manual invocation. `state.ts` reads current or legacy settings, writes temp then renames. | Stale owner cleanup, changing worktrees and unsupported state versions can disagree with the visible selection. |
| History tools | `pi-search/search.ts:registerSearch` → `history.ts` index keyed by first entry object. A generation counter invalidates deferred 8 ms slices. | A fork may share a root but not a suffix. Match positions and text budgets use UTF-16 offsets; serialization can hide damage. |
| Keyboard and redraw | `pi-vim/index.ts:VimEditor` interprets key sequences; `pi-scrollback/host.ts` caches prompt spans from Pi and `context.ts` chooses a label. | Resize may arrive mid-command or with prompt text only partly visible. Inspect the real screen as well as editor state. |

## Scope and priorities

Root `package.json` activates eight extensions. `pi-search` is a separate workspace listed in the README, so drive it explicitly. Shared usage notices and on/off commands cross extension boundaries. No independent database or broker is required. Treat the package READMEs as claims to check, not evidence they hold.

- **History:** inspect `git log --oneline --grep='fix('`: #518 and #503 point to reply accounting across reconnects; #557 and #562 to text/stream boundaries. These are leads, not confirmed current defects. No external issue history assumed.
- **Existing tests:** 104 tracked `*-properties.test.ts` files at the base, Rust gateway properties, local fake clocks and SDK iterators, native setup fixtures, and six terminal scripts. The fake clock does not model OS scheduling. A successful ledger append is not a fresh read; a matching sticky label does not prove the transcript underneath was preserved.
- **Cross-cutting risk:** status and actual effect can diverge at a boundary (provider result vs cleanup, acknowledgment vs replay, context label vs grid). Prefer independent observers after each transition. Do not infer crash durability from a same-process round trip.

## pi-feedback since a0f95ca6

Refreshed 2026-12-16 at `308812a0` with a single-agent pass over the sut-discovery focuses (no subagents were available). Paths are under `packages/pi-feedback/`. README statements below are claims the catalog tests, not established behaviour.

### Components and data flow

| Component | Path | State it touches |
| --- | --- | --- |
| Recorder | `feedback.ts:507-834` | Appends `report`, `user`, `signal` rows; `runFailures` (in memory, cleared at `before_agent_start`, `:622`) links reports to failed calls; `reportQueue` serialises reports and `/feedback <reason>` in one process. |
| Call counter | `calls.ts:24-73` | In-memory counts per session/tool, flushed as a `calls` row at `agent_end` and `session_shutdown`; a failed write re-adds the counts under a new event ID. |
| Ledger | `ledger.ts:338-603` | Append through an `a+` handle; after writing, compare the handle's inode with the path's and retry up to 10 times (`appendRows`). `readLedger` reads staged files, the live file and late staged files, retries up to 5 times if the live `dev:ino` changed, and keeps the first row per ID. |
| Compactor | `compact.ts:287-318` | Once a day at `session_start` (or `pi-feedback compact`): rename live to `.compact-<time>-<rand>`, claim orphans older than 10 minutes, rewrite rows (drop retired, repeated and old excluded rows; shorten old errors), append back, unlink, stamp. No lock. |
| Queue | `queue.ts`, `links.ts`, `rates.ts` | Pure projection: groups by `owner`+`fingerprint`; linked reports join the signal's group without adding records; rates come from `calls` rows windowed by resolves; `fixedIn` from the repository's own packages (`packages.ts`). |
| Areas | `report-area.ts`, `feedback.ts:600-624` | Area enum from Pi's registry at `session_start` and `before_agent_start`; re-registers the tool only when `sameAreas` is false. |
| Triage | `triage-run.ts`, `triage-select.ts`, `triage-stream.ts`, `triage-tool.ts`, `triage-sync.ts`, `prompts/triage.md` | Selection skips groups with a suppressing verdict until a record arrives from a session dated after it (session date = its first ledger row). A run opens a git worktree and branch, runs a child Pi in JSON mode with the `triage_verdict` tool, folds its stream (3 invalid verdicts abort it), runs gates, commits, pushes, runs `gh pr create`, appends a `triage` row and removes the worktree in `finally`. `triage sync` appends a `resolve` for each merged PR with no later resolve. |
| Footer | `footer.ts`, `review.ts` | `setStatus("feedback", …)` from a ledger read guarded by a sequence number; `detach` at shutdown. |

### Concurrency and lifecycle

- Several Pi processes share one ledger. Appends rely on `O_APPEND` and the inode check; compaction relies on `rename`. Nothing locks across processes: two compactors, two `triage sync` runs or two triage runs can overlap.
- Ordering uses wall-clock ISO strings (`at`) from different processes: `triage-sync.ts:25-28` and `triage-select.ts:14-62` compare them, so clock steps change outcomes.
- `/feedback` commands run immediately even while the agent streams (Pi `extensions.md`), so they interleave with pending `tool_execution_end` handlers.
- `/feedback triage` runs the CLI with `pi.exec` and a 90-minute timeout; Pi terminates with SIGTERM. Node runs no `finally` on SIGTERM (probe), so cleanup in `runTriage` is skipped.

### Failure-prone areas (probe results are offline, temporary ledgers)

- Compaction can lift a triage suppression by dropping a session's earliest row (probe: reproduced).
- Compaction can change `ownerDir` (probe: `/Y` → `/X`).
- Concurrent or clock-skewed `triage sync` writes repeated `resolve` rows, which reset `rateBeforeResolve` and can hide a recurrence (probe: reproduced).
- Duplicate lines on disk after overlapping append and compaction (probe: every one of 15 rounds), removed by readers; no loss observed.
- Reads overlapping compaction: 573 reads on APFS missed nothing. Retry exhaustion and Linux inode reuse untested.
- Footer: a stale failed read overwrites the `/feedback` note (probe: reproduced); the status itself is guarded.
- Triage leaves the worktree and branch when killed or when `openWorkspace` fails before the `try` (code reading plus SIGTERM probe).

### Existing tests

Fixed-example vitest for compaction (`test/compact.test.ts`), the footer (`test/footer.test.ts`), areas (`test/report-areas.test.ts`), triage selection and fold (`test/triage.test.ts`) and an offline end-to-end triage with a scripted model, a bare git remote and a fake `gh` (`test/triage-e2e.test.ts`). Hegel properties exist for links and rates (`test/links-properties.test.ts`), the footer with a stubbed reader (`test/footer-properties.test.ts`), selection (`test/triage.test.ts`) and user reports (`test/user-report-properties.test.ts`). The only cross-process test (`test/ledger-process.test.ts`) has writers but no compactor. No test kills a compactor or a triage run, runs two syncs at once, or skews the clock.

## Assumptions

Static model of the pinned checkout. No live provider, cross-machine deployment, OS sleep, or hosted fault injection. Use only synthetic session contents and isolated paths.

## Open Questions

Scope answer for 2026-12-16, verbatim: "start, no other documents". Real-world incidence and scheduling distributions are unknown. Linux inode reuse during compaction is untested.
