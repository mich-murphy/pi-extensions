# Review and store the ledger

This page explains how to review the ledger, how `pi-feedback` groups failures, and what the ledger keeps.

## Run a ledger command

Before you begin, get a checkout of this repository that you trust. From its root, run `npm ci` once to install the dependencies.

To run a ledger command, use the following command. Replace `COMMAND` with a command from the table:

```sh
node --experimental-strip-types packages/pi-feedback/cli.ts COMMAND
```

The following table lists the commands:

| Command | Effect |
| --- | --- |
| `queue` | Lists the groups to review: owned failures, Pi core candidates, written reports, and reopened groups. |
| `queue --all --json` | Lists every group as JSON, including failures without an owner and groups with excluded records. |
| `reports` | Lists the written reports. |
| `compact` | [Compacts the ledger](#compact-the-ledger). |

In the output, an area names the part of Pi or the MCP server in the report, not the cause of the failure. `queue --json` no longer includes `rate` or `rateBeforeResolve`.

## Resolve or dismiss a group

The following table lists the commands that record a decision:

| Command | Effect |
| --- | --- |
| `resolve GROUP COMMIT LAYER` | Records that a commit fixed the cause. |
| `dismiss GROUP REASON` | Records that there's nothing to fix. |
| `reopen GROUP REASON` | Returns a group to the queue. |

Replace the following:

- `GROUP`: the group ID from the queue
- `COMMIT`: the ID of the commit that fixed the cause, as 7 to 40 lowercase hexadecimal characters
- `LAYER`: where you fixed it, which is `architecture`, `types`, `lint`, `test`, or `docs`
- `REASON`: a short explanation, in quotation marks if it contains spaces

The command doesn't check the commit in Git.

## How groups work

A group collects the records of one failure. Three separate rules decide what happens to it.

**Open or closed:** resolving or dismissing a group closes it, and `queue` hides it. To list closed groups too, use `queue --all --json`. A new counted failure, a report about the group, or `reopen` opens it again. An excluded failure alone doesn't.

**Ready for review:** a group is ready if it's open, has an owner other than Pi core, and has counted records from at least two sessions. Closing a group resets the count.

**Legacy decisions:** a saved triage outcome of `recorded` or `pr-opened` hides the group from `queue` (unless you add `--all`) and keeps it from counting toward the footer indicator. A later outcome of another kind doesn't change this. The group returns to review after one of the following happens:

- A session that started after the outcome adds a record to the group.
- A report reopens the closed group.
- You run `reopen` for the group, even if it's already open.

If an earlier session records the failure again, the group can reopen, but the queue still hides it.

### Find the owner

The queue labels a group `repo`, `upstream`, or neither. Use the owner and the evidence to find the fault, because the call that failed, the tool that reported it, and the owner can differ.

## How the model reports a problem

The model reports problems with the `harness_feedback` tool. It gives an area, such as an extension name, `pi`, `instructions`, or `environment`, and a specific component. If the tool rejects an area, it lists the valid ones.

A report links to one group of failures in the current run if its component matches the tool. For the extensions in this repository, a single matching group is enough even if the tool name doesn't match. An ambiguous report stands alone. A linked report doesn't count as another failure.

## Where the ledger is

The ledger is `harness-feedback/ledger.jsonl` in your Pi agent directory, which is `~/.pi/agent` unless you set `PI_CODING_AGENT_DIR`. It contains tool failures, reports, and decisions. Older ledgers can also include call counts, search outcomes, and triage outcomes. The extension no longer records call counts, but still reads them for legacy triage. Make sure that only you can read the ledger and its backups. The extension shortens long text.

## Compact the ledger

If you need the original evidence for an incident, copy the ledger before you start Pi again or run `compact`.

Pi compacts the ledger when a session starts, at most once a day. To compact it immediately, run `compact`. Don't edit the file yourself.

Compaction keeps the following:

- Counted records, reports, decisions, and legacy call counts and triage outcomes
- The first failure in each group
- A failure that a report links to, if the report's group or a group that it links to has ever been resolved, dismissed, or given a legacy triage outcome of `recorded` or `pr-opened` in the same ledger

Compaction can remove other excluded failures after 30 days, and shorten error text after 7 days. If it removes a failure, reports lose their link to it. It also removes duplicates and lines that it can't read. It keeps rows that are added while it runs.
