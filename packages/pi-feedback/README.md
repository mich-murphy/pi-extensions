# `pi-feedback`

## Commands

`/feedback off` stops automatic recording for this session and hides `harness_feedback`. New sessions start with recording on. You can still file manual reports with `/feedback <reason>`.

Even when recording is off, `/feedback triage` uses the current model and can open a pull request. `/feedback triage --dry-run` saves a manual report instead. Use the [standalone CLI](#triage-with-a-model) for a dry run.

## What it records

Recording saves tool failures and counts, and model or user reports. A model report links to one failure group in the current run when its component names the tool. For this repository’s extensions a single matching group also suffices. Ambiguous reports stand alone. Linked reports don’t count as another occurrence. `/feedback off` doesn't erase the ledger or earlier context.

## Areas

Report the tool or extension that failed, or use `pi`, `instructions`, or `environment`. Pi rejects unsupported areas and lists the current choices. Give a specific component and leave secrets out.

## Owners

The queue labels a group `repo`, `upstream`, or neither. Use the recorded owner and the evidence to find the fault; a failed call, its reporting tool, and its owner need not be the same. Records without a known owner aren't eligible for automatic triage.

## Ledger

The local ledger is `harness-feedback/ledger.jsonl` under `PI_CODING_AGENT_DIR` (normally `~/.pi/agent`). Restrict it and its backups to yourself. Text is shortened and common credentials become `<secret>`, but redaction misses secrets written in plain text. Local recording does not transmit the ledger. Triage can send evidence to your provider.

Compaction retains counted records, reports, call counts and resolution history. It can remove old excluded failures, but always keeps each group's first failure, and can shorten old error text. A report's link to a failure ends when that failure is removed. A failure linked to a report stays if the report's own group, or any group it links to, has ever been resolved or dismissed in the same ledger file, or has a triage row there whose outcome is `recorded` or `pr-opened`. Compaction doesn't see rows added while it runs. Copy the ledger before investigating an incident if you need the original evidence. Use `compact` through the CLI rather than editing it in place.

## Triage the ledger

From this checkout, list reports without calling a model:

```sh
node --experimental-strip-types packages/pi-feedback/cli.ts reports
```

Use `queue` for review. It shows owned failures, Pi core candidates, written reports and reopened groups. It skips resolved and dismissed groups. It also skips a group whose triage outcome is `recorded` or `pr-opened` until a session that started after the verdict records it, a new report reopens it or you reopen it. A counted failure from an earlier session can reopen the group without lifting the verdict. A ready group needs counted records from at least two sessions.

Use `resolve <group> <commit> <layer>` when a commit fixed the cause. Use `dismiss <group> <reason>` when there is nothing to fix. A new counted failure, a new report or a manual reopen reopens either. An excluded failure alone doesn't.

Use `queue --all --json` to list every group, including unowned automatic failures and excluded records. An area identifies the reported component or MCP server, not who caused the failure. `null` rates mean absent counts, not zero.

## Search outcomes

Use the CLI's `outcomes` command to inspect search self-hits by Pi version and fingerprint of the installed search source. An unknown result is included in the opportunity count but makes the rate `null`; no cohort is not zero failures. A self-hit is the current direct search finding its own entry, not an older search. This doesn't measure relevance. The aggregate omits queries, excerpts and IDs, but timestamps can still associate it with a session.

To compare a source revision, export its tree from a trusted repository and pass `outcomes --fingerprint <export>/packages/pi-search/index.ts`. A matching digest identifies the sampled source files, not the whole deployment or loaded module state.

## Triage with a model

Run triage from a git checkout. A copy installed by Nix isn't one, so `/feedback triage` stops there. Read `triage --help` before running `triage --dry-run`. A dry run skips pushing and opening a pull request, not installation scripts, provider calls, local checks, commits or ledger updates. Triage uses a temporary worktree of `origin/main` and can send redacted tool arguments and results from session files. Check the group and provider first.

Without `--model`, standalone triage selects the highest `openai/gpt-<version>-sol` listed by Pi. `/feedback triage` instead uses the session's model. Set `PI_FEEDBACK_TRIAGE_EXTENSIONS` to extra extension file paths separated by `:` only if the run needs them.

A fix that passes the gate can open a pull request. `triage sync` checks GitHub and records merged fixes as resolved, unless the group was resolved or dismissed after the pull request opened. Triage never files an upstream issue; review the saved `upstream.md` and file it yourself if appropriate. Use `triage log` to find the run; traces live at `harness-feedback/triage/<run>/` under the agent directory and can include the prompt, session, logs and patch. Review them before sharing.

If another run holds the lock, wait for that run. After a crash, the next run cleans up that ledger's recorded unfinished worktrees. Don't remove every `feedback-triage/*` worktree or branch: another agent directory can own it.
