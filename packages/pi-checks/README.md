# pi-checks

Runs the repository's [prek](https://prek.j178.dev) pre-commit hooks on the files Pi edited, before Pi goes idle. If a hook still fails, Pi sees the output and gets one more turn to fix it.

## Install

Run `pi install git:github.com/mich-murphy/pi-extensions`, or [load only some extensions](../../README.md#install). It needs `prek` on `PATH` and has no settings.

## Commands

| Command | Effect |
| --- | --- |
| `/checks` | Toggles checks for this session. |
| `/checks on` | Turns checks on for this session. |
| `/checks off` | Turns checks off for this session and forgets the files edited so far. |

Checks are on when a session starts.

## How it behaves

The extension records each file that a successful `edit` or `write` call changed. When a run completes and Pi is about to settle, it runs:

```bash
prek run -q --color never --stage pre-commit --files <edited files>
```

from the repository root, with only the edited files inside that repository.

| Result | What happens |
| --- | --- |
| The hooks pass | Nothing. |
| A hook fails | prek runs again, because a fixer fails the run in which it changes a file. |
| The second run passes | Pi shows a note listing the files the hooks fixed in place. |
| The second run fails | Pi shows the hook output and continues once to fix it. Later failures in the same prompt are shown without continuing. |
| prek cannot run, for example a broken config or prek missing | Pi shows the first line of the error and does not continue. |
| prek takes longer than 120 s | Pi shows that prek stopped and does not continue. |

It does nothing when:

- the run was aborted or ended with an error,
- the project is not trusted (`ctx.isProjectTrusted()`), because the hooks run the repository's own commands,
- the working directory is not in a Git repository, or the repository has no `prek.toml`, `.pre-commit-config.yaml` or `.pre-commit-config.yml`,
- no edited file is inside the repository.

Hooks with `pass_filenames: false`, such as a whole-repository typecheck, check the whole repository. A failure that already exists before Pi's edits is reported too.

prek with `--files` checks the files as they are on disk, including unstaged and untracked changes, and does not stash anything.
