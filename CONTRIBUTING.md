# Contributing

## Set up

The [Nix](https://nixos.org/) flake provides Node.js, the pinned Rust toolchain, and a C compiler. Some end-to-end tests also need Python 3.

```sh
nix develop        # or: direnv allow
npm ci
```

To try your working copy of one extension, run `pi -e ./packages/pi-vim/index.ts`.

## Check your change

Before you open a pull request, run the full gate. CI runs the same command:

```sh
npm run check
```

It stops at the first failure:

| Step | Command | Fails on |
| --- | --- | --- |
| Format | `npm run format:check` | Unformatted TypeScript, JSON, or configuration |
| Lint | `npm run lint` | Any finding, including warnings |
| Types | `npm run typecheck` | Any TypeScript error |
| Rust | `npm run check:rust` | Gateway `fmt`, `clippy`, test, or `rustdoc` failure |
| Tests | `npm run test:coverage` | A failing test, or coverage below 80% |
| Fallow | `npm run fallow` | Dead code, duplication, a function over the complexity limit, or a file over 1,000 lines |
| Markdown | `npm run markdownlint` | Any Markdown lint finding |
| Prose | `npm run vale` | Any Vale Google style alert |

Don't hide gate failures behind `tail` or `tee`. If you need a pipeline, use `set -o pipefail`.

The native adapter test needs the built gateway. In a fresh clone, run `npm run check:rust` or `cd packages/pi-peers/gateway && cargo build --locked` before `npx vitest run`.

### Git hooks

To install the [prek](https://prek.j178.dev/) hooks, run `prek install`.

| Stage | Runs | Time |
| --- | --- | --- |
| `pre-commit` | Hygiene, format, lint, Markdown lint, Vale, types, Fallow, gateway `cargo fmt`, and tooling tests, on changed files | Seconds |
| `pre-push` | Gateway build, coverage suite, then Fallow health | About 2 minutes |
| `manual` | `npm run check:rust`, both Hegel suites with a random seed, and every Bombadil suite | 15 minutes or more |

If a fixer changes a file, the hook fails. Stage the result and commit again. Before a change to terminal behaviour, the gateway, or a property, run:

```sh
prek run --stage manual --all-files
```

### Lint policy

[`oxlint.config.ts`](oxlint.config.ts) extends [`@cloudflare/oxlint-config`](https://www.npmjs.com/package/@cloudflare/oxlint-config). Project rules only add to the preset or make it stricter. When you update the preset, turn on its new rules and fix their findings in the same change. `pi-notify/max-length` limits `notify` text known at lint time to 100 characters.

Fix findings instead of silencing them:

- Suppress a rule only on the offending line, with a reason: `// oxlint-disable-next-line <rule> -- <reason>`.
- Replace type assertions with an Effect Schema decode, `satisfies`, or a type annotation. If an assertion is unavoidable, use `// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- <checked invariant>`, never a `SAFETY:` comment.
- Test any `Schema.declare` guard that checks less than its type claims against the real producer, as in [`packages/pi-claude/test/sdk-release-contract.test.ts`](packages/pi-claude/test/sdk-release-contract.test.ts).
- Don't add `fallow-ignore` comments, raise thresholds, or exclude files.

To list only the Fallow findings your branch introduces, run `npm run fallow:audit`.

## Remove a test that adds no detection

[Fallow mutation testing](https://docs.fallow.tools) records which tests fail on each small code change, or _mutant_. A test _detects_ a mutant when it fails on it. A _unique detection_ is a mutant that only one test detects. After reading a test with no unique detection, you can remove it unless one of these holds:

- It's the regression test of a fixed defect or a property counterexample.
- It's the readable example of a contract that a property or large test covers.
- It's a property test.
- It's a boundary case that a property's generator doesn't draw.
- It checks behaviour mutants can't reach: a child process, a real terminal, the gateway binary, a type-level contract, or a user-facing error message.
- Only other candidates share its detections. Remove at most one of those.
- Its evidence is incomplete: a covering mutant timed out or broke the file, or `kill_matrix_complete` is `false`.
- Only another package's tests share its detections.

Low complexity doesn't make a test removable.

### Run a removal pass

`.fallowrc.json` names every mutation operator. Run mutation in the Docker sandbox:

```sh
npm run mutation -- packages/pi-retry --kill-matrix --format json --quiet > .fallow/reports/pi-retry.json
# Read each test with no unique detection, and remove the ones the rule allows. Then:
npm run mutation -- packages/pi-retry --kill-matrix --format json --quiet --compare /reports/pi-retry.json
npm run test:coverage
```

The `--compare` run must list no lost mutant, and coverage must not fall. Give every test a title that's unique in its file and stable between processes, because Fallow matches results to tests by title.

To check named tests only, pass `--kill-matrix-for <file>` or `--kill-matrix-for '<file>::<describe> > <test>'`. For pi-peers, exclude slow process tests with a temporary Vitest config passed through `--runner-config`. List the same files under `ignorePatterns` in a temporary copy of `config/fallow-mutation.jsonc`. Use the same configurations for the baseline and `--compare`, and don't commit them. On a busy host, pass `--setup-timeout 15m`.

The weekly [tests audit](.github/workflows/tests-audit.yml) lists tests with no unique detection in the files changed that week. It never fails.

## Property tests

Property tests use `@hegeldev/hegel` and take settings from `propertySettings()` in `test-support/hegel-settings.ts`. The pull request gate replays seed 12345. A nightly workflow runs the TypeScript and Rust properties with a random seed and 2,000 cases.

| Variable | Effect |
| --- | --- |
| `HEGEL_SEED` | Replaces the seed, an integer from 0 to 2^64 - 1 |
| `HEGEL_TEST_CASES` | Replaces the case count |

```sh
npm run test:properties
npm run test:properties:rust
HEGEL_SEED=42 HEGEL_TEST_CASES=500 npm run test:properties -- packages/pi-vim
```

To reproduce a nightly failure, run the same command with the seed and case count from the log.

- Before you fix the code, turn every counterexample into a regression test with an explicit example. Hegel's failure database is off.
- If the oracle or generator allows a state that can't occur, fix the property.
- Don't raise a timeout to fix a slow property. Make it cheaper. Wrap an inherently long timeout in `propertyTimeout()`.

The three `sdk-offline-*-properties.test.ts` files in pi-claude run at most three cases and skip outside macOS. `npm run test:claude-offline-gate` runs them and fails instead of skipping.

### Terminal properties

[Bombadil](https://antithesishq.github.io/bombadil/terminal/) drives the real `pi` command in a terminal emulator and checks properties against the screen. Specifications are `packages/<name>/test/bombadil/*.bombadil.ts`. `scripts/bombadil-pi.ts` starts the pinned Pi offline in a throwaway home.

```sh
npm run test:bombadil                  # pi-vim
npm run test:bombadil:scrollback
npm run test:bombadil:skills
npm run test:bombadil:peers:setup
npm run test:bombadil:peers:success    # builds the debug gateway first
npm run test:bombadil:peers:messages   # builds the debug gateway first
BOMBADIL_TIME_LIMIT=10m npm run test:bombadil
```

- Specifications run in Bombadil's engine, not Node. Import `effect/Predicate`, not the root `effect` or `effect/Schema`.
- To log every byte Pi writes, set `PI_TUI_WRITE_LOG` to a path.
- A failing run prints its trace directory. Replay it with `bombadil terminal test --reproduce <trace>`, or shrink it with `bombadil terminal shrink --trace <trace>`.
- Traces take 150 to 300 MB each. When no run is active, run `rm -rf "$TMPDIR"/bombadil_terminal_*`.
- The [Bombadil workflow](.github/workflows/bombadil.yml) runs each suite on every pull request. Run them locally when you upgrade `@earendil-works/pi-coding-agent`.

To check a new property, break the code it guards and confirm that the run fails.

## Verify behaviour in real Pi

After you change one of these packages, run its skill:

| Skill | Use after changing |
| --- | --- |
| [verify-pi-claude](.agents/skills/verify-pi-claude/SKILL.md) | The Claude provider or the pinned Agent SDK. Needs a Claude subscription. |
| [verify-pi-retry](.agents/skills/verify-pi-retry/SKILL.md) | Resume or retry behaviour |
| [verify-pi-skills](.agents/skills/verify-pi-skills/SKILL.md) | The toggle menu, saved state, prompt filtering, or the read guard |

## Dependencies

- Pin npm dependencies to exact versions.
- Put `@earendil-works/*` in `peerDependencies` with a `*` range. Pi supplies them.
- Put other runtime packages in the owning package's `dependencies`.
- The Rust gateway uses Cargo ranges with a committed `Cargo.lock`. Run every Cargo command with `--locked`.

Renovate merges digest, pin, and patch updates automatically. Pi packages and the Claude Agent SDK wait for review. For the SDK, follow the [SDK upgrade steps](packages/pi-claude/docs/sdk-upgrade.md).

Renovate updates npm lockfiles without installing dependencies. This relies on the Claude Agent SDK stub being an empty local package. When Renovate or npm changes major version, or the `file:` overrides change, check that an npm update followed by lock file maintenance leaves no installed tree. Both lockfiles must pass the CI provenance check.

## Naming

Name each extension `pi-<word>`, where one word says what it does.

| What | Convention | Example |
| --- | --- | --- |
| Package directory and `name` | `pi-<word>` | `packages/pi-skills` |
| Slash command | At most one, `/<word>`, with actions as arguments | `/claude [status\|usage]` |
| Session toggle | `/<word> [on\|off]`, from `packages/shared/on-off-command.ts` | `/coffee off` |
| Model tools | `<word>_<action>` | `peers_send` |
| Environment variables | `PI_<WORD>_<SETTING>` | `PI_CLAUDE_PATH` |
| Files in the agent directory | `pi-<word>.json` or `pi-<word>/` | `pi-skills.json` |
| Commit scope | `<word>` | `fix(peers): …` |

Check a new command against Pi's built-in commands first. Pi renames duplicates to `/name:1` and `/name:2`. When you rename something saved in a session, settings, or the agent directory, keep reading the old name. Never rewrite or delete the user's old data.

## Pull requests

- Write commit messages as `type(scope): summary`.
- Keep each pull request to one change.
- When you change what a user sees or configures, update the package README.

## Write documentation

- A package README covers what it does, usage, commands, configuration, and limitations. Put design notes in the package's `docs/` folder and contributor steps here.
- Follow the [Google developer documentation style guide](https://developers.google.com/style). Write in the present tense, without release history, test counts, or dates.
- Use tables for settings and commands.
