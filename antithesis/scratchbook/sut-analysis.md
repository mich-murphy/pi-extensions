---
sut_path: /Users/michael/dev/pi-extensions
commit: a0f95ca6e401cf376877b7d3ad6d930682315618
updated: 2026-12-15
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
| Report or tool failure | `pi-feedback/feedback.ts` → `ledger.ts` JSONL → `queue.ts` groups. Reports chain on one registration's promise; signals have a separate hook. | An append can finish before a note fails. Another reader may discard a torn line. Do not assume cross-process serialization. |
| Resources and prompts | `pi-skills/index.ts` learns session identity, filters prompts and handles manual invocation. `state.ts` reads current or legacy settings, writes temp then renames. | Stale owner cleanup, changing worktrees and unsupported state versions can disagree with the visible selection. |
| History tools | `pi-search/search.ts:registerSearch` → `history.ts` index keyed by first entry object. A generation counter invalidates deferred 8 ms slices. | A fork may share a root but not a suffix. Match positions and text budgets use UTF-16 offsets; serialization can hide damage. |
| Keyboard and redraw | `pi-vim/index.ts:VimEditor` interprets key sequences; `pi-scrollback/host.ts` caches prompt spans from Pi and `context.ts` chooses a label. | Resize may arrive mid-command or with prompt text only partly visible. Inspect the real screen as well as editor state. |

## Scope and priorities

Root `package.json` activates eight extensions. `pi-search` is a separate workspace listed in the README, so drive it explicitly. Shared usage notices and on/off commands cross extension boundaries. No independent database or broker is required. Treat the package READMEs as claims to check, not evidence they hold.

- **History:** inspect `git log --oneline --grep='fix('`: #518 and #503 point to reply accounting across reconnects; #557 and #562 to text/stream boundaries. These are leads, not confirmed current defects. No external issue history assumed.
- **Existing tests:** 104 tracked `*-properties.test.ts` files at the base, Rust gateway properties, local fake clocks and SDK iterators, native setup fixtures, and six terminal scripts. The fake clock does not model OS scheduling. A successful ledger append is not a fresh read; a matching sticky label does not prove the transcript underneath was preserved.
- **Cross-cutting risk:** status and actual effect can diverge at a boundary (provider result vs cleanup, acknowledgment vs replay, context label vs grid). Prefer independent observers after each transition. Do not infer crash durability from a same-process round trip.

## Assumptions

Static model of the pinned checkout. No live provider, cross-machine deployment, OS sleep, or hosted fault injection. Use only synthetic session contents and isolated paths.

## Open Questions

No outside project references supplied yet. Real-world incidence and scheduling distributions are unknown.
