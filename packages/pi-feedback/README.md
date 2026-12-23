# `pi-feedback`

Records Pi tool failures and feedback in a local ledger so you can review recurring problems and track fixes.

## Get started

[Install the Pi extensions](../../README.md#get-started) and start Pi. New sessions start with automatic recording on. To file a report, run `/feedback REASON`, where `REASON` describes what went wrong. Leave secrets out of reports.

## Commands

Use these commands in Pi:

| Command | Effect |
| --- | --- |
| `/feedback off` | Stops automatic recording for the session and hides `harness_feedback`. It doesn't erase the ledger or earlier context. |
| `/feedback REASON` | Saves a manual report, even when recording is off. |
| `/feedback triage` | Runs model triage and can open a pull request, even when recording is off. |

`/feedback triage --dry-run` saves a manual report instead of running triage. To run triage without pushing or opening a pull request, see [Triage with a model](#triage-with-a-model).

## Tools

When the model reports an issue with `harness_feedback`, it names the tool or extension that failed, or uses `pi`, `instructions`, or `environment` as the area. The tool rejects unsupported areas and lists the available choices. For a useful report, name a specific component.

## Triage the ledger

From the root of this checkout, install the dependencies, and then list the reports. Neither command calls a model:

```sh
npm ci
node --experimental-strip-types packages/pi-feedback/cli.ts reports
```

To run another ledger command, replace `reports` with one of the following commands. `GROUP` is the group ID from the queue, `COMMIT` identifies the fix, `LAYER` names where you fixed it, and `REASON` explains the dismissal. Quote `REASON` if it contains spaces.

| Command | Effect |
| --- | --- |
| `queue` | Lists groups for review: owned failures, Pi core candidates, written reports, and reopened groups. |
| `queue --all --json` | Lists every group as JSON, including unowned automatic failures and groups with excluded records. |
| `resolve GROUP COMMIT LAYER` | Marks a group resolved when a commit fixes the cause. Use `architecture`, `types`, `lint`, `test`, or `docs` for `LAYER`. |
| `dismiss GROUP REASON` | Dismisses a group when there's nothing to fix. |
| `compact` | Compacts the ledger. Use this command instead of editing the ledger in place. |

In queue output, an area identifies the reported component or MCP server, not who caused the failure. A `null` rate means the count is unavailable, not zero.

## Inspect search outcomes

Use the CLI's `outcomes` command to inspect search self-hits by Pi version and installed search source fingerprint. A self-hit occurs when a direct search finds its own entry, not when it finds an older search. This metric doesn't measure relevance.

The opportunity count includes unknown results. If any result is unknown, the rate is `null`. A missing cohort doesn't mean zero failures. The aggregate omits queries, excerpts, and IDs, but timestamps can still link it to a session.

To compare a source revision, export its tree from a trusted repository and pass `outcomes --fingerprint EXPORT_DIR/packages/pi-search/index.ts`, where `EXPORT_DIR` is the absolute path to the exported tree. A matching digest identifies the sampled files, not the whole deployment or loaded module state.

## Triage with a model

Run triage from a Git checkout of `pi-extensions`. A copy installed by Nix isn't a checkout, so `/feedback triage` can't process a ready group from that copy. Before you run triage, check the group and provider. Triage fetches `origin/main` from GitHub into a temporary worktree and installs its npm packages. It can send redacted tool arguments and results from session files to your provider.

For the standalone CLI, replace `reports` in the [ledger command](#triage-the-ledger) with `triage --help` before you try `triage --dry-run`. A dry run skips pushing and opening a pull request. It can still fetch the repository, run installation scripts, call the provider, run local checks, make commits, and update the ledger.

Without `--model`, standalone triage selects the highest-version `openai/gpt-VERSION-sol` model listed by Pi, where `VERSION` is the model version. In Pi, `/feedback triage` uses the session's model if one is set. Otherwise, it uses the standalone default.

A fix that passes the checks can open a pull request. To check GitHub for merged fixes and mark them resolved, run `triage sync`. It skips groups that you resolve or dismiss after the pull request opens. Triage never files an upstream issue. If appropriate, review the saved `upstream.md` and file the issue yourself.

To find a run, use `triage log`. Under the Pi agent directory, `harness-feedback/triage/RUN/` holds the traces for `RUN`, the run directory name. Traces can include the prompt, session, logs, and patch. Review them before sharing.

## Configuration

Set `PI_FEEDBACK_TRIAGE_EXTENSIONS` to extra extension file paths separated by `:` only if triage needs them.

## How it works

The following diagram shows how a failure becomes a fix. Each step is labeled with what starts it:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/feedback-life-narrow.svg">
  <img src="../../docs/images/feedback-life.svg" alt="Pi records failures automatically. You run feedback triage to find a fix, merge the fix on GitHub, and then run triage sync to mark the failure resolved.">
</picture>

**Figure 1.** Recording stays on your computer. Triage sends redacted evidence to your model provider.

### Record failures and reports

The ledger stores tool failures, call counts, and model or user reports. A model report links to a single failure group in the current run when its component matches the tool. For this repository's extensions, a single matching group can suffice even without a tool name match. Ambiguous reports stand alone. Linked reports don't count as another occurrence.

### Assign ownership and review groups

The queue labels groups `repo`, `upstream`, or neither. Use the recorded owner and the evidence to find the fault. The failed call, reporting tool, and owner can differ. Unowned groups and groups owned by Pi core aren't eligible for automatic triage. A ready group needs counted records from at least two sessions.

By default, `queue` skips resolved and dismissed groups. A counted failure, new report, or manual reopen reopens a resolved or dismissed group. An excluded failure alone doesn't.

The queue also skips a group with a triage outcome of `recorded` or `pr-opened`. It shows the group again if a session that started after the verdict records it, a new report reopens it, or you reopen it manually. A counted failure from an earlier session can reopen the group without lifting the verdict.

### Store and compact the ledger

The ledger is `harness-feedback/ledger.jsonl` under `PI_CODING_AGENT_DIR` (normally `~/.pi/agent`). Keep the ledger and its backups accessible only to you. Local recording doesn't transmit the ledger. The extension shortens text and replaces common credentials with `<secret>`, but it can miss secrets written in plain text.

Compaction retains counted records, reports, call counts, resolution history, and each group's first failure. It can remove old excluded failures and shorten old error text. If compaction removes a failure, any report that links to it loses that link.

Compaction keeps a linked failure if the report's own group or any group the report links to was ever resolved or dismissed in the same ledger, or has a triage row there with a `recorded` or `pr-opened` outcome. Compaction doesn't see rows added while it runs. If you need the original evidence, copy the ledger before investigating an incident.

## Troubleshoot

If another run holds the triage lock, wait for it to finish. After a crash, the next run cleans up recorded unfinished worktrees for that ledger. Don't remove every `feedback-triage/*` worktree or branch. Another agent directory might own it.

## Get help

To ask a question or report a problem, see [Get help](../../README.md#get-help).
