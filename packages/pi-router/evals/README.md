# Model router eval tasks

This task set uses bug fixes and features from merged pull requests. The public
set spans several extensions and change sizes. Its offline Vitest graders fail
on the original code and pass on the merged solution, following Anthropic's
[guide to agent evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents).

## Task format

[`tasks.jsonl`](tasks.jsonl) contains one JSON object per line. [`task.ts`](task.ts)
defines the schema.

| Field | Meaning |
| --- | --- |
| `id`, `pr` | Unique ID (`pr-<number>` or `<prefix>-pr-<number>`) and matching GitHub pull request number. |
| `repo` | GitHub `owner/name` slug. |
| `base`, `reference` | Full commit SHAs for the first parent and the squash merge. |
| `area` | Free-form area, such as `pi-retry`, `web`, or `packages/contracts`. |
| `size` | TypeScript source lines added and removed in this set: small is under 40, medium is under 200, and large is 200 or more. Test code does not count. |
| `prompt` | Behavior to implement, without the solution or grader code. |
| `tests` | Non-empty list of distinct repo-relative test paths from the reference commit. |
| `command` | Grader as an argument array, for example `["npx", "vitest", "run", "test/file.test.ts"]`. Exit 0 means pass. |
| `setup` | Optional list of argument arrays, for example `[["bun", "install", "--frozen-lockfile"]]`. With no setup, the eval copies the source checkout's `node_modules`. Use `[]` when there are no dependencies. |
| `shell` | Optional argv prefix for each setup command, the agent, and the grader. The prefix runs in the trial checkout, and the runner appends the command's arguments without quoting or evaluating them. |

If a grader checks the dependency versions in the exported revision, use
its lockfile instead of copying dependencies. For npm, set
`"setup": [["npm", "ci", "--ignore-scripts"]]`.

Pin tools to the exported repository's `flake.lock` when possible, for example
`["nix", "develop", ".", "--command"]` for its dev shell or
`["nix", "shell", "--inputs-from", ".", "nixpkgs#ast-grep", "--command"]` for
one package from its inputs. Without a repository flake, use an exact revision,
not a floating package source. Verify the wrapper on both revisions.

The committed task file is public. Put internal tasks in
`<agentDir>/pi-router/evals/tasks.jsonl`, **never** in this repository. The agent
directory is `$PI_CODING_AGENT_DIR`, or `~/.pi/agent` if unset. This checkout
supplies `mich-murphy/pi-extensions`; find other repositories through
`<agentDir>/pi-router/repos.json`, for example:

```json
{"owner/internal-repo": "/absolute/path/to/internal-checkout"}
```

Tasks with unresolved repositories are reported and skipped. Keep both commits
available locally; IDs must be unique across the two files.

## Validate the tasks

From the repository root, with the current dependencies installed, run:

```sh
node --experimental-strip-types packages/pi-router/evals/validate.ts
node --experimental-strip-types packages/pi-router/evals/validate.ts --task pr-416
```

The validator checks that the graders fail on the base with the reference tests
overlaid, then pass on a separate export of the reference. For the bundled
Vitest graders it also checks that exactly the specified suites ran and examines
the base failures, counting an import failure only if the merge adds that
source module. It never calls a model.

## Run a model

```sh
node --experimental-strip-types packages/pi-router/evals/run.ts \
  [--agent pi] --model provider/id [--thinking high] [--runs 3] [--task pr-323] \
  [--timeout-minutes 30] [--concurrency 1] [--extension ./extension.ts] \
  [--probe-url https://api.openai.com] [--rerun-errors]
```

Omit brackets when supplying an option. Repeat `--task` to select multiple tasks
or omit it to select both task files. Repeat `--extension` for additional Pi
extensions. Relative extension paths are resolved from the invoking directory.
Pi uses the CLI declared by the checkout's pinned `pi-coding-agent` dependency,
not a global installation. It runs in JSON mode without saving a session and
uses the normal Pi agent directory for logins and configuration. The stream
format, including retry events, is documented in the installed package's
[`docs/json.md`](https://unpkg.com/@earendil-works/pi-coding-agent@1.9.0/docs/json.md#retry-events).

To run Gemini 4 Neon in the same Pi harness as Sol, sign in with
[`/login google-ai-ultra`](https://unpkg.com/@earendil-works/pi-coding-agent@1.9.0/docs/subscriptions.md#google-ai-ultra-plan),
then select a public task:

```sh
node --experimental-strip-types packages/pi-router/evals/run.ts \
  --model google-ai-ultra/gemini-4-neon --thinking medium --runs 1 --task pr-323
```

The Google Antigravity CLI (`agy`) backend remains available for comparisons
with earlier agy runs. To use it, install `agy`, sign in, and put it on `PATH`:

```sh
node --experimental-strip-types packages/pi-router/evals/run.ts \
  --agent agy --model gemini-4-neon-medium --runs 1 --task pr-323
```

`--agent pi` is the default. With `--agent agy`, use the model ID from
`agy models`, without a provider prefix. `--thinking` and `--extension` are
Pi-only; for agy, choose effort in the model ID. The checkpoint and traces
use the `agy-gemini-4-neon-medium` stem after the date, and the recorded model
is `agy/gemini-4-neon-medium`. This compares **route configurations** (the agy
harness plus Neon versus the Pi harness plus Sol), not the models alone.

### Fairness on public tasks

A model could look up the merged fix for these public repositories. For every
agy attempt, the runner starts a new project (`--new-project`), disables
slash-command expansion, enables the terminal sandbox (`--sandbox`), and
runs headlessly with approvals skipped. It passes session-only
`--settings` with `permissions.deny` set to `read_url(*)`, `execute_url(*)`,
and `mcp(*)`. Google documents those rules in
[CLI permissions](https://antigravity.google/docs/permissions/#cli-fine-grained-permissions).
They target URL reads, browser navigation, and MCP execution, not tool
visibility. A no-prompt `stream-json` check on agy 1.5.25 still advertised
`search_web`, browser tools, and `delete_knowledge`. The
[CLI settings schema](https://antigravity.google/schemas/v1/settings.json)
does not document a tool list or a CLI memory switch. Do not treat this as a
web ban: search, shell access, or other paths can still affect the comparison.

[`--new-project`](https://antigravity.google/docs/projects/) creates a distinct
project for each attempt; two no-prompt starts from the same directory created
different local project IDs. This separates project context, not global
Antigravity state. agy still uses the logged-in home: `agy models` in a fresh
`HOME` could not authenticate. Isolation from account- or home-wide memory is
unverified. Neither backend changes the user's saved settings.

For both backends, `webCalls` counts observed calls to named web, search,
fetch, or browser tools across the trial's attempts, including Pi's nested
codemode calls to Exa and Parallel MCP tools. Local code search is not counted.
The summary counts trials with any such calls; this does not change outcomes.
Zero is not proof a trial stayed offline: the counter does not inspect shell
commands, account context, or activity absent from the event stream. Old rows
without `webCalls` are unmeasured.

### Trial lifecycle

Each trial gets a fresh archive in the OS temp directory and a new Git
repository with one commit, no remotes and no reference object. Dependency
copies are private to the trial (`cp -cR`, then `cp -R` if needed); copied
links that point outside the trial are removed. Setup runs before the agent and again
before grading; setup and grading use an isolated home. Without `shell`, the
runner starts each executable directly. With `shell`, the agent inherits the
wrapper's `PATH`. Pi's built-in `bash` tool normally runs non-login `bash -c`,
which keeps that `PATH`. If a custom `shellPath` or `shellCommandPrefix` resets it,
remove the override or have it preserve the inherited `PATH`. The offline
`eval-offline/bash-bun` model in [`test/scripted-provider.ts`](test/scripted-provider.ts)
checks this by calling `command -v bun` through Pi's `bash` tool.
The runner snapshots the patch after the agent exits and before writing the reference
versions of the grader files. On timeout or interruption it stops the owned
subprocesses, keeps any available trace, and removes the trial. This isolates
trial history and dependencies, **not** the host: the agent and
its tools have the permissions of the invoking user. Use only trusted tasks,
grading commands and extensions. For private tasks, the selected provider must
be approved to receive the prompt and code from the internal repository.

Checkpoints never go in this repository. Public task checkpoints go in
`<agentDir>/pi-router/evals/public/results/`, and private task checkpoints in
`<agentDir>/pi-router/evals/results/`; the runner refuses a results directory
inside the checkout. A new Pi checkpoint is named
`<YYYY-MM-DD>-<provider>-<model-id>-pi@<version>.json`. agy and older Pi
checkpoints omit the `-pi@<version>` suffix. The runner writes the checkpoint atomically after
each trial. Restart with the same agent, model, thinking level and task file
bytes to continue, even after midnight. Pi also requires a matching recorded Pi
version. A different version starts a separate checkpoint, even on the same day.

Only one invocation should write a particular checkpoint at a time. On restart,
recorded infrastructure errors and usage-limit timeouts become pending again
and their rows are replaced when the reruns finish. Use `--rerun-errors` to
also re-queue other errors, including errors from old checkpoints without an
infrastructure flag. Passes, fails and other timeouts remain recorded; move the
checkpoint aside to rerun those.
Keep extensions, agent configuration and the runner version unchanged when resuming
a comparison.

Before starting a trial and again before invoking the agent, the runner sends an HTTPS
HEAD request with a five-second timeout. `--probe-url` selects the endpoint
(default `https://api.openai.com` for Pi and `https://antigravity.google` for agy). Any HTTP response shows the endpoint is
reachable, even if it does not serve HEAD or requires authentication. On probe
failure, the runner logs that it is waiting, checks again every 30 seconds,
and logs when it resumes. This waiting uses no phase budget or trial time.
During the agent phase, it also probes every 30 seconds and checks again at the
deadline if no outage has been observed.

Each trial records the final attempt's outcome, elapsed `seconds`, physical
`provider/model` IDs, and summed token usage and cost. Pi reports completed assistant messages;
[agy](https://antigravity.google/docs/cli/headless/#streaming-json) reports
completed steps. agy output already includes thinking tokens; the runner
records cost as 0 because agy reports no cost. A recovered Pi auto-retry does not override the grader's pass or fail.
Errors and timeouts include a reason and phase; `infra: true` marks network or
provider faults, including provider 404s, unknown models, and agent timeouts
where the probe or agent events indicate an outage. The runner starts a fresh
trial after an infrastructure fault once the network gate permits it, up to
three attempts for the same task/run. If all three attempts hit a provider usage
limit (`usageLimit: true`), such as an exhausted Google AI Ultra allowance, the
runner saves the trial and stops the entire run. Rerun the same command after
the limit resets to continue. The final trial records `attempts` and the total
number of Pi auto-retry starts (`retries`) across those attempts. Earlier
checkpoints decode without the new fields.

| Phase | Budget | Work |
| --- | --- | --- |
| `export` | 10 minutes | Export the base, initialize Git, and copy dependencies if needed. |
| `setup` | 10 minutes total | Run setup before the agent and again before grading. |
| `agent` | `--timeout-minutes` (default 30) | Run the selected agent, including its tools. |
| `grade` | 10 minutes | Restore the grader files and run the grading command. |

Non-infrastructure timeouts count as unsuccessful attempts. Errors and
infrastructure timeouts are excluded from pass rates. The checkpoint summary
and end-of-run output count final infrastructure errors, final infrastructure
timeouts, and total Pi retries. With no gradable outcomes or
non-infrastructure timeouts, the overall pass rate is `null`.

### Read a trial

Find the task ID, run number, outcome and reason in the checkpoint. Then open
`<agentDir>/pi-router/evals/traces/<result-file-stem>/<task>-<run>-a<N>/`, where
`<N>` is the attempt number (1–3) and the stem is the checkpoint filename
without `.json`. A resumed attempt gets a unique additional suffix if the path
already exists. Older traces have no attempt suffix.

| File | What to inspect |
| --- | --- |
| `events.jsonl` | The agent's raw JSON event stream: tool calls, model replies and provider diagnostics. |
| `patch.diff` | Changes against the exported base, including non-ignored untracked files, before the grader files are overlaid. |
| `grader.log` | The grading command's stdout and stderr, including failing checks. |
| `setup.log` | Stdout and stderr from both setup runs, including install errors. |

These traces are local for **both** public and private tasks and are never
written inside a Git worktree. A phase that did not run can leave an empty log;
traces can be incomplete or unavailable without changing the outcome. Keep raw
traces private. Review and redact checkpoint reasons before sharing them: even
a public task can produce sensitive diagnostics.

## Dropped tasks

- `pr-212`: The only grader mocks widget removal without disposing the old
  widget. Pi disposes widgets when replacing or clearing them (see
  `setExtensionWidget` in the [Pi 1.5.0 source](https://unpkg.com/@earendil-works/pi-coding-agent@1.5.0/dist/modes/interactive/interactive-mode.js)).
  The mock rejects a valid implementation that relies on Pi for cleanup.
