# `pi-feedback`

Lets agents report friction with Pi's tools, extensions, skills, and instructions. It also records failed tool calls. Both go to a local ledger that you triage with the `pi-feedback` script.

## Commands

| Command | Effect |
| --- | --- |
| `/feedback` | Toggles recording for this session. |
| `/feedback on` | Turns recording on and asks Pi to show the `harness_feedback` tool. |
| `/feedback off` | Turns recording off and hides the tool from the model. |
| `/feedback triage` | Triages the top ready group with the current model, as described in [Triage with a model](#triage-with-a-model). |
| `/feedback <reason>` | Records your own report, such as `/feedback the read kept failing`. Any text other than `on`, `off` or `triage` counts as a reason. |

Recording is on by default. The session file stores the setting, so it survives reopening, `/reload`, compaction, and `/tree`. A new session, fork, or clone starts with recording on. If Pi exits before the first message, the setting is lost. If saving fails, the command warns and applies the setting until Pi reopens the session.

A report you write with `/feedback <reason>` is saved even while recording is off, because you asked for it, and it doesn't change the setting. Only the reason comes from you. The extension adds the session, lineage, model, Pi version and the IDs of every failed tool call in the current agent run, whatever the tool or owner. The current run starts at the last `before_agent_start`, so while Pi is idle it is the run that just finished. Extension commands run straight away even while the agent is streaming, so a report typed mid-run links the failures so far. A message says which group the report joined, and a `Harness feedback filed` note (hidden from the model) goes into the session. If the note can't be saved, the report still counts and the next `/feedback on` or `off` message says so.

While recording is on, the tool is visible only if Pi's tool list includes it. `--tools`, `--no-tools`, `--exclude-tools`, and the restored session history can keep it hidden.

In the terminal UI, the footer shows `feedback ●` while recording is on and the ledger has a group that `/feedback triage` would pick. The extension reads the ledger again at session start, after compaction, after `/feedback triage`, and after a report is recorded, not on every turn. If the read fails, the footer entry stays hidden and the next `/feedback on` or `off` message says why.

## What it records

- **Reports**: the model calls `harness_feedback` when something gets in its way, even after a workaround. Each report names an `area`, chosen from a closed list (see [Areas](#areas)), and a free-text `component` for the specific tool, command, file or setting. The tool ignores repeat reports in a session. The repeat check still applies after restarting Pi with the same session file. The tool writes the ledger row before adding the `Harness feedback filed` session note (hidden from the model), and the report still counts if the note fails.
- **Signals**: every failed tool call, with its error text and Pi's tool call ID.
- **Call counts**: how many times each tool was called and how many of those calls failed, as a `calls` row per session. The extension adds up counts in memory and writes them at the end of each agent run (`agent_end`) and at `session_shutdown`, only when something was called. Failed writes are retried; shutdown warns about any batches it could not confirm. Calls inside a codemode script count under their own tool, and a script failure that repeats a nested error doesn't count as a failure, the same rule as for signals. `harness_feedback` calls don't count. Nothing is counted while recording is off.

**Linking reports to failures.** When the model calls `harness_feedback`, the extension, not the model, adds the IDs of failed calls from the same agent run to the report as `toolCallIds`. A run starts at Pi's `before_agent_start` event, which fires once per submitted prompt. Pi also fires `agent_start` when it continues a run internally, so that event would split one run. Only signals that were written count, and a failure links only if:

- the failing tool's area equals the report's area, and, for area `pi`, its tool name also equals the report's component, lowercased and trimmed, such as `read`, or
- its owner equals the report's owner and that owner isn't `unattributed`, such as a `pi-claude` tool failure under a report about `pi-claude`.

A report in area `instructions` about `AGENTS.md` therefore doesn't link to an unrelated `bash` failure, and a report about `pi`'s `read` doesn't link to a `bash` failure.

## Areas

The `area` parameter is an enum, so Pi rejects any other value and its error lists the allowed ones. The extension builds the list from Pi's registry, using each tool's and extension command's `sourceInfo`, not from a list of known packages:

- `pi`: Pi's built-in tools, commands and CLI, including codemode and other `builtin:` extensions.
- `instructions`: `AGENTS.md`, skills, prompt templates and context files.
- `environment`: the shell, `TMPDIR` and checkout setup.
- One value per extension package that registered a tool or command: an extension in this repository by its directory, such as `pi-claude`, and any other by the `name` in the nearest `package.json` above its entry file, such as `@gotgenes/pi-subagents`. An extension without one is `extension:<file or directory name>`.
- `mcp:<server>` for each MCP server, such as `mcp:exa`, from its tools' `mcp__<server>` namespace, including servers still connecting.

The first three always come first, and the rest are sorted. Pi runs every extension's factory before `session_start`, and `getAllTools()` throws while extensions load, so the tool starts with the three fixed values and the extension rebuilds the list at `session_start` and at each `before_agent_start`. It registers the tool again only when the list changed, such as when an MCP server connects, because a changed tool declaration costs a prompt-cache miss. The ledger stores `area` as plain text, and reports written before it existed have none, so ledgers from other machines and older versions still read.

Each record has the session ID, the model, and Pi's version. A failed call inside a codemode script is recorded once. The script's own failure is recorded too, unless it repeats that error.

## Owners

Code assigns each record to one owner:

1. The extension in this repository that registered the failing tool, or else the installed extension package that registered it, such as `@gotgenes/pi-subagents`. The package is the nearest `package.json` above the tool's `sourceInfo.path`, the same lookup that builds the report areas. Pi's docs call `sourceInfo` "the canonical provenance field".
2. `pi-claude`, for `pi_claude_sdk_validation_error`, a failed `bash` result replaced by a quarantine notice, or a path, access, or option error that names a Claude scratch or project directory on the same line.
3. For a report, the report's area when it is an extension in this repository or an installed extension package. Otherwise the `pi-claude` evidence above, found in the report's `actual` text.
4. Otherwise `unattributed`, including Pi's built-in tools, MCP servers, `pi`, `instructions` and `environment`.

Pi sends the finished tool result after the quarantine hook, without identifying which extension changed it. For automatic failure signals, feedback checks the whole Bash quarantine notice and, when there is structured output, requires it to carry the same notice. Shell output that merely quotes the safety instructions or quarantine wording is not evidence. Explicit reports can still describe quarantine in their own words.

A record owned by an installed package also saves `ownerDir`, the package's install directory, so triage can point the model at its code. Rows keep the owner they were written with: an older `unattributed` row from an installed package's tool stays in its own group.

The queue shows a group as `pi-core` only if every record is a built-in tool failure that names existing Pi paths. The records must also come from at least two sessions, and none can be `parallel-batch` or an outside-service failure.

These records don't count toward a group:

- **`parallel-batch`**: a call failed on a missing path that another call in the same batch writes.
- **Outside service**: an Exa, Parallel, `webfetch`, or `websearch` call that failed on an HTTP status, connection, DNS, TLS, timeout, rate limit, `CRAWL_NOT_FOUND`, or insufficient credit.
- **Command exit**: an `unattributed` `bash` failure with a non-zero exit status at the end of the saved error. Timeouts, aborted commands, and failures without a saved exit status still count unless another exclusion applies.

## Ledger

Records go to `~/.pi/agent/harness-feedback/ledger.jsonl`, or under `PI_CODING_AGENT_DIR`. The ledger requires owner read and write access (normally mode `0600`). Nothing leaves the machine. Text fields that exceed 2,000 UTF-16 code units keep the start and end, separated by an ellipsis, to preserve details like a Bash exit status.

If the ledger already ends without a newline, the next append adds one without rewriting existing bytes. Readers skip an incomplete row but keep a complete row missing only its final newline, and read the new rows separately. Concurrent recovery can add a blank line, which readers ignore. If another writer tears its write between the tail check and the append, it can still hide the next row. This is not a power-loss guarantee.

**Retention.** At session start, at most once a day, Pi compacts the ledger automatically. It moves the live file aside, rewrites its rows, and appends them back to a new live file, so rows written meanwhile aren't lost. Readers also read a moved-aside file, and the next compaction picks up one an interrupted compaction left behind. Compaction:

- Removes repeated rows, unreadable rows, and the retired `verdict`, `same_cause`, and `owner` rows.
- Replaces broken Unicode, so strict JSON readers such as `jq` accept every row.
- Removes excluded failure records older than 30 days, except the newest excluded record in each group, the one from the session that started last, the newest one that saved an install directory, the first row of each session whose ID isn't a UUIDv7, and any record before a group's first `resolve`. These exceptions keep the queue, `ownerDir` and triage's choice of group unchanged.
- Cuts the error text of failure records older than 7 days to 600 code units, keeping the start and end, unless that would change whether the record is excluded or the queue's example text.

Counted records, reports, user reports, `calls` rows, signals a report links to, and `resolve` and `reopen` rows are always kept, so the queue's counts don't change. Rows of types this version doesn't know are kept as they are. A compaction failure shows in the `/feedback` message.

Secrets become `<secret>`. This covers common token formats, URL passwords, `Authorization`, `Bearer`, and cookie values, and values of names that contain key, secret, password, token, credential, auth, session ID, or cookie. A bare `Bearer` value shorter than 12 characters is redacted only when `Bearer <value>` appears alone on a line. Placeholders such as `${API_KEY}` stay. A password in plain prose isn't found.

## Triage the ledger

To list reports, run:

```sh
node --experimental-strip-types packages/pi-feedback/cli.ts reports
```

| Command | Effect |
| --- | --- |
| `reports [--json] [ledger.jsonl ...]` | Lists model and user reports, newest first. `GROUP` is the group of the failure a report links to, if any. `--json` shows every saved field, plus `group` and, for a linked report, `linkedGroups`. |
| `queue [--all] [--json] [ledger.jsonl ...]` | Lists open groups, ready ones first. `--all` adds resolved groups. |
| `resolve <group> <commit> <architecture\|types\|lint\|test\|docs>` | Marks a group fixed by a commit at that layer. |
| `reopen <group> <reason>` | Reopens a resolved group. |
| `triage [--group <group>] [--dry-run] [--model <provider/id>]` | Asks a model to triage the top ready group, as described in [Triage with a model](#triage-with-a-model). |
| `triage sync` | Resolves each group whose triage pull request has merged. |
| `triage log [--json]` | Lists triage runs, newest first. |
| `compact` | Compacts the ledger now instead of waiting for the next session start, as described in [Ledger](#ledger), and prints how many rows it kept, removed, and shortened. |

Pass several ledgers, such as copies from other machines, to read them together without duplicates.

Records with the same owner and fingerprint form a group. The fingerprint is the tool and its error text without paths, URLs, IDs, and numbers, or a report's area, component (lowercased, with whitespace collapsed) and kind, such as `pi: read/tool_error`. Reports written before areas existed keep their component-and-kind fingerprint, so they don't join the new groups. A group is ready when it's open or reopened, its owner isn't `pi-core` or `unattributed`, and it has counted records from at least two sessions. `FIXED IN` (`fixedIn` in `--json`) is `repo` when the owner is a package in this repository, `upstream` when it is an installed package from elsewhere, and `-` (`null`) for `pi-core` and `unattributed`. `--json` also gives `ownerDir`, the newest install directory its records saved, or `null`. Ready groups rank by sessions × records, doubled if a report says the problem blocked work. A new record reopens a resolved group.

A report whose `toolCallIds` match signals of the same session joins those signals' groups instead of its own. It counts toward `blocked` and is listed in `linkedReports`, but it isn't another record: the signal is the occurrence. A report that links to nothing keeps its own group.

A user report (`type: "user"`) linked the same way joins those groups too, never as another record, and is listed in `userReports` so you can see the user pointed at it. One that links to nothing gets its own `unattributed` group with the fingerprint `user/` plus the reason, normalised like error text and lowercased, so repeat complaints share a group. Such a group never becomes ready, because `unattributed` groups don't. `userReports` lists the user reports of every group. `reports` lists user reports too: `SOURCE` is `user` or `model`, and a user report's `IMPACT` is `-` and its `SUMMARY` is the reason.

`queue --json` adds failure rates to each group of failed tool calls. `tool` is the failing tool. `rate` covers the time since the last `resolve`, or all time for a group never resolved, and `rateBeforeResolve` covers the time between the previous `resolve` and the last one. Each has `calls` (calls of that tool in `calls` rows in that time), `records` (the group's counted records in that time, at most the failures those rows report for each session) and `rate` (`records / calls`). `rate` is `null` when there are no counts, as in ledgers written before call counting, not 0. Report groups have `tool`, `rate` and `rateBeforeResolve` set to `null`, and so does `rateBeforeResolve` for a group never resolved. The table doesn't show rates.

`SESSIONS` counts distinct sessions. `PARENT/SELF` counts distinct parent IDs, or the session's own ID if it has no parent. `?` means no record has lineage, and `>=N` means some lack it.

## Search outcomes

Run `node --experimental-strip-types packages/pi-feedback/cli.ts outcomes [ledger.jsonl]` to see how often `search_history` returns its own tool-call entry. This measures what Pi returns after result hooks, not the search implementation in isolation. It counts self-hits per recorded direct search, including queries that cannot match their own arguments. Changes in query mix or other extensions can change that rate.

- **Opportunity:** a completed direct execution with exactly one identifiable `search_history` call in the latest assistant entry on the current branch. Nested calls, calls that did not execute, ambiguous same-entry searches, and explicit query errors do not count.
- **Failure:** the structured hits include that exact entry as a `search_history` tool call. Older search calls do not count as self-hits. **Success** means no self-hit; it does not require a match or prove relevance. `withOtherMaterial` counts classifiable calls that returned a hit outside search/read-history tool traffic, whether or not there was also a self-hit.
- **Unknown:** the execution finished but failed or had no classifiable result. Unknowns remain in the opportunity count and make `failureRate` `null`. No cohort means unobserved, not zero failures. Feedback writes no empty rows.

The report groups by Pi version and a SHA-256 fingerprint of the **installed** `pi-search/index.ts`, `search.ts`, `history.ts`, and `shared/on-off-command.ts`. Feedback takes the path from Pi's tool registry, checks the bytes when recording starts and before writing outcomes, and stops counting until recording restarts if the source no longer verifies. Turning recording off discards pending counts. The feedback status notes batches that failed verification or whose writes could not be confirmed. Writes are best effort and aren't retried to avoid counting a partial write twice. This verifies stable installed source bytes at two observations, **not** in-memory module identity, a Git revision, dependency versions other than the reported Pi version, or changes between those checks. Dirty or installed copies are not assigned a Git revision. A stable copy with different bytes belongs to a different cohort.

To check a full revision, export its tree to a temporary directory from a trusted Git repository and run `outcomes --fingerprint /absolute/path/to/export/packages/pi-search/index.ts`. Compare that digest to the report; a match identifies the same four source files, not the status of the entire deployment. Investigate a nonzero self-hit count against that build. A cohort with no self-hits does not establish search quality or rule out a regression under different queries.

The aggregate `search-outcome` rows use the existing ledger and survive compaction. They contain no session or tool-call IDs, queries, excerpts, model identifiers, source paths, or report text. Timestamps and nearby ledger rows can still link a batch to a session.

## Triage with a model

`pi-feedback triage` hands one ready group to a model and turns its verdict into a pull request or a ledger row. Code does every step it can; the model only investigates, edits files, and ends with one `triage_verdict` call.

1. Code picks the top ready group, or `--group`. It skips a group with an active verdict: `not-ours`, `duplicate`, `cannot-reproduce`, `upstream`, or an opened pull request. A record from a session that started after that verdict makes the group eligible again. A session starts when it is created: the time in its ID when the ID is a UUIDv7, as Pi creates them, or otherwise its first ledger row. A session created before the verdict that first records the group after it doesn't count. The queue still lists the group.
2. It adds a git worktree of `origin/main` in a temporary directory, on a new `feedback-triage/<group>-<run>` branch, and records the worktree, branch and repository in `workspace.json` in the run's trace. Even dry runs use the network; `npm ci` runs the checkout's permitted lifecycle scripts.
3. It gathers evidence: up to five records from different sessions, linked reports, the failed calls' arguments and results from your Pi session files, redacted and cut like ledger text, the owner package's recent commits, earlier verdicts and resolutions, and the SHA-256 of the ledger it read. For duplicate checks, it includes the IDs and redacted fingerprints of up to five live groups with the same owner and similar wording. These are leads, not proof of a shared cause. It renders [`prompts/triage.md`](prompts/triage.md) with the evidence inside a `data` element marked untrusted.
4. It runs the checkout's own Pi in JSON mode, in the worktree, with your agent directory so your provider login works. Pi loads only this package's `triage_verdict` tool and the repository extension that registers the model's provider, such as `pi-claude` for `claude/...`, with no other extensions, skills, prompt templates, themes, MCP servers or context files. It fails before starting if no extension registers the provider and Pi has no models for it. `PI_FEEDBACK_TRIAGE_EXTENSIONS` adds extension files, separated by `:`.
5. `triage_verdict` checks the verdict against a schema and returns any error to the model. After three invalid calls the run ends. For a group fixed `upstream`, the evidence has `upstreamPackage` with the package and its install directory, which the model may read but not change, and `fix` is invalid: the model returns `upstream` with a `package`, an issue `title` and a Markdown `body`. `upstream` naming a package in this repository is invalid, because that package can be fixed here.
6. For `upstream`, code writes the issue to `upstream.md` in the trace and records the outcome `recorded`. It never files the issue: filing in someone else's repository is for you to do.
7. For `fix`, code stages the changes, runs `npm run check` in the worktree, commits, pushes the branch and runs `gh pr create`. Missing gate tools or a failing check record `gates-failed` and stop before the commit. `--dry-run` stops before the push.
8. It records the outcome once it handles the model result. A timeout stops the run without a triage row. It removes the worktree, branch and temporary directory and deletes `workspace.json` only after cleanup succeeds.

The model is `--model`, or for `/feedback triage` the session's current model. Without either, it is the `openai` model with the highest version among IDs that are exactly `gpt-<version>-sol`, such as `gpt-6.2-sol`, in `pi --offline --list-models sol`. Variants such as `gpt-6.2-sol-healthcare` don't count. `openai` is built into Pi, so the default loads no provider extension.

The `triage` row records the group, verdict, `outcome` (`pr-opened`, `gates-failed`, `recorded`, `invalid-verdict` or `dry-run`), pull request, model, token usage, the prompt version (the first 16 hex digits of the template's SHA-256), the ledger digest, the extensions loaded, and the trace directory. Compaction keeps triage rows. The trace, at `harness-feedback/triage/<run>/` in your agent directory, keeps the prompt, the run setup, Pi's session, event stream and stderr (including partial output on model timeout), model-listing stderr, the patch and the install and check logs, and `upstream.md` for an `upstream` verdict.

Only one `triage` or `triage sync` runs at a time for a ledger, including `/feedback triage`, which runs `triage`. Each takes `harness-feedback/triage.lock` next to the ledger, which names its process ID, host, start time and command, and removes it when it ends. While a live process on this host holds the lock, another command prints who holds it, since when, and exits with status 1, and `/feedback triage` shows that as a warning. The holder refreshes the lock every 30 seconds. A lock whose process has ended, or that hasn't been refreshed for 2 minutes, from any host, is taken over, and the command says so.

A run killed before it could clean up, for example with SIGKILL, leaves its worktree, branch and temporary directory, and its `workspace.json`. The next `triage` run, holding the lock, removes what each remaining `workspace.json` of this ledger names, runs `git worktree prune`, and prints what it removed. It leaves alone `feedback-triage/*` worktrees and branches that no record of this ledger names, because they may belong to a live run under another agent directory.

`triage sync` asks `gh` about each opened pull request and appends a `resolve` naming the merge commit and the verdict's layer once it has merged. Nothing else writes `resolve` for a triage.

Context files stay off so a run depends only on the prompt version and the evidence. The prompt tells the model to read `CONTRIBUTING.md` and the owner package's README, and `npm run check` enforces the repository's rules whatever the model read.
