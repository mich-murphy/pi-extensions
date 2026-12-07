---
name: verify-pi-skills
description: Verify pi-skills end to end with the checkout's pinned Pi devDependency - menu usability, keyboard changes, persistence, restart, and repository-wide worktree policy through an isolated real terminal UI, plus prompt caching, toggle notes, the read guard, and subagents following the parent through RPC with an offline recorder model. Use after changing toggle UI, discovery, state, prompt-filter, guard, or cache behaviour; no provider calls unless live mode is explicitly confirmed.
---

# Verify `pi-skills`

Read [the feature map](features/README.md) first. This skill drives real Pi. Drive only instances the helper creates. A full verification runs both `verify.py` and `model.py`.

## Run the terminal journeys

From the checkout root, with dependencies installed, run:

```sh
.agents/skills/verify-pi-skills/scripts/verify.py doctor
.agents/skills/verify-pi-skills/scripts/verify.py drive --feature all
```

It needs Python 3, Node, Git, tmux, and the pinned `@earendil-works/pi-coding-agent` devDependency, an exact version in the root `package.json`. The helper runs that package's `bin` with Node and never a global `pi`.

- `doctor` is read-only. It checks executables, that the installed Pi and its `--version` match the pin, and the extension entry point. If it fails, stop. Never drive a user's session instead.
- Each drive creates a private tmux socket, HOME, agent directory, two disposable Git repositories, and a linked worktree with fixture skills under `/tmp/pi-skills-state-*`.
- Pi runs with `--no-extensions -e <checkout>/packages/pi-skills/index.ts --no-mcp --no-prompt-templates --no-themes --approve --offline --no-session --verbose --tui-mode regular` and an allowlisted environment with no provider keys. `launch.json` records the exact argv.
- Ready means the terminal lists the extension without an error and `/skills` opens. A `No models available` warning is expected.

`--feature` also takes `menu`, `changes`, or `scope`. Each run starts fresh. `scope` runs `changes` first, through the menu. The helper sends only `/skills`, its invalid-argument case, `/reload`, `/quit`, and keys.

## Acceptance

The helper prints `/tmp/pi-skills-evidence-*` before it drives. It keeps `launch.json`, `fixture.json`, `source.json`, `actions.json`, current-pane `*.txt` and `*.ansi.txt` captures, `*.svg` screen images rebuilt from captured cells, `*.state.json` snapshots, `side-effects.json`, and `result.json`.

- Proof needs the user action, the resulting screen, and the file side effect. A final screen, a mocked callback, or helper-written state isn't proof.
- Require `status: passed`, `serverStopped`, `ownedProcessesStopped`, and `scratchRemoved` all `true`, and `cleanupErrors: []`.
- Report every feature marked `not executed`. Never infer it from a neighbouring journey. `verify.py` always marks `guard` not executed, because it sends no model prompt.
- A nonzero exit means an unmet expectation. Never weaken a journey to pass.
- `--offline` isn't a firewall. This skill doesn't prove strict context isolation or that the shell guard blocks every read.

## Run the model journeys

`scripts/model.py` drives the same pinned Pi in RPC mode with the offline recorder `scripts/recorder-provider.ts`. It registers `recorder/codex-like`, which keeps mid-conversation system messages in place, and `recorder/collapse-like`, which folds them into the head. It logs every request to `runs/<run>/requests.jsonl` and scripts tool calls from the markers `READ-FILES: a|b`, `RUN-BASH: cmd`, and `SPAWN-CHILD`.

```sh
M=.agents/skills/verify-pi-skills/scripts/model.py
E=$(mktemp -d /tmp/pi-skills-model-proof-XXXXXX)
export PI_SKILLS_CACHE_DEBUG=1   # optional
"$M" launch --evidence "$E"
"$M" doctor --evidence "$E"
"$M" drive --evidence "$E" --scenario all --model all
"$M" report --strict --evidence "$E"
"$M" compare --evidence "$E" --baseline <earlier report.json>   # optional
"$M" cleanup --evidence "$E"
```

- Scenarios: `steady`, `toggle-mid`, `toggle-back`, `toggle-twice`, and `instruction-off` ([cache](features/cache.md)), `guard` ([guard](features/guard.md)), and `subagent` ([subagent](features/subagent.md)).
- `launch` builds a fixture under `/tmp/pi-skills-model-*` with `legacy-notes` turned off. Evidence must be a fresh `/tmp` directory.
- The helper resets the state file before each run and rewrites it atomically between prompts (`state-before-prompt-N.json`).
- `report` writes `report.json` and `report.txt`. `--strict` also fails any system patch after request 1. Exit 0 is pass, 1 fail, and 2 blocked.
- `cleanup` removes only scratch. Run it after failures too.

Live mode, `--live claude --confirm-subscription-usage`, uses the user's subscription allowance. Ask first, follow `verify-pi-claude`, and run one short caching scenario. `guard` and `subagent` never run live.

## Recover after a forced stop

The drive's cleanup stops only its private tmux server and recorded PIDs. It never stops processes by name or uses the default socket. If the harness was stopped before cleanup, check ownership in `launch.json`, then use only its socket:

```sh
tmux -S /private/tmp/pi-skills-state-<run>/tmux.sock list-panes -a -F '#{pane_pid} #{pane_current_command}'
tmux -S /private/tmp/pi-skills-state-<run>/tmux.sock kill-server
```

Wait for the pane processes to exit, then remove that scratch path. Never remove `/tmp/pi-skills-evidence-*`.
