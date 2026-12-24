# Triage with a model

Triage asks a model to find and fix the cause of a recorded failure. This page explains what triage does, and how to run it.

## Before you begin

**Warning:** Triage does the following without asking you first:

- It runs package installation scripts and the repository's checks.
- It sends evidence from the ledger and your sessions to your model provider. This includes tool arguments and results, reports, and earlier decisions. Redaction can miss secrets.
- It lets the model run shell commands. The temporary worktree isn't a sandbox. Only instructions tell the model not to publish anything itself.
- It saves traces that can contain sensitive data.
- If a fix passes the checks, it commits the fix, pushes a branch to `origin`, and opens a pull request. The commit includes every file that the model changed, except ignored files and `node_modules`.

To prepare for triage, do the following:

1. Get a Git checkout of `pi-extensions` that you trust. A copy that Nix installed isn't a checkout.
2. [Set up the development tools](../../../CONTRIBUTING.md#set-up). Without them, a fix can't pass the checks.
3. Sign in to GitHub with `gh`, so that triage can open a pull request.
4. Check the group in the [queue](ledger.md#run-a-ledger-command).
5. [Check which model triage uses](#choose-the-model).

## What triage does

Triage does the following:

1. It selects a group that's [ready and not skipped](ledger.md#how-groups-work). If there isn't one, it stops.
2. It fetches `main` from the checkout's `origin` remote. If that fails, it uses the local copy of `origin/main`.
3. It creates a temporary worktree and installs the npm packages.
4. It sends the evidence to the model, which looks for a fix.
5. If the model proposes a fix, triage runs `npm run check`. If the checks fail, triage records the outcome and doesn't commit the fix.
6. If the checks pass, triage commits the fix, pushes a branch, and opens a pull request.
7. It records the outcome in the ledger, and removes the temporary worktree.

If the push works but a later step fails, the branch or pull request can stay on GitHub.

Triage doesn't file issues in other projects. If the fault is upstream, review the saved `upstream.md`, and file the issue yourself.

## Choose the model

In Pi, triage uses the session's model. On the command line, it uses the model from `--model`. If neither is set, triage uses the highest version of `openai/gpt-VERSION-sol` that Pi lists. If there isn't one, triage stops.

If another extension provides your model and triage can't find it, set `PI_FEEDBACK_TRIAGE_EXTENSIONS` to the path of the extension file. Separate more than one path with `:`.

## Do a dry run

A dry run doesn't push a branch or open a pull request. It still does everything else, including sending evidence to your provider, letting the model run commands, and updating the ledger.

Use the command line for a dry run. In Pi, `/feedback triage --dry-run` saves a report instead.

```sh
node --experimental-strip-types packages/pi-feedback/cli.ts triage --dry-run
```

## Run triage

To run triage, use `/feedback triage` in Pi, or run the following command:

```sh
node --experimental-strip-types packages/pi-feedback/cli.ts triage
```

The following table lists the options:

| Option | Effect |
| --- | --- |
| `--group GROUP` | Considers only this group. The group must still be ready. Replace `GROUP` with its ID. |
| `--model PROVIDER/ID` | Uses this model. |

To see the usage and side effects without running triage, run `triage --help`.

## Mark merged fixes as resolved

After you merge a pull request from triage, run the following command. It checks GitHub, and records merged fixes in the ledger. It doesn't call a model:

```sh
node --experimental-strip-types packages/pi-feedback/cli.ts triage sync
```

The command skips groups that you resolved or dismissed after the pull request opened.

## Find the traces of a run

To list the recorded outcomes, run the following command:

```sh
node --experimental-strip-types packages/pi-feedback/cli.ts triage log
```

The traces are in `harness-feedback/triage/RUN/` in your Pi agent directory, where `RUN` is the name of the run. They can include the prompt, session, logs, and patch. Review them before you share them.

## Troubleshoot

- **Another run holds the lock:** wait for that run to finish.
- **A run crashed:** start triage again. The next run cleans up the unfinished worktrees that this ledger recorded. Don't remove every `feedback-triage/*` worktree or branch yourself, because another agent directory might own some of them.
