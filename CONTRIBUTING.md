# Contributing

## Set up

```sh
nix develop        # or: direnv allow
npm ci
```

The flake provides Node.js 26, the pinned Rust toolchain, and a C compiler. Vitest doesn't support Node.js 25. Some end-to-end tests also need Python 3. To try an extension, run `pi -e ./packages/pi-vim/index.ts`.

## Check your change

Run `npm run check` before you open a pull request. CI runs the same command. Don't hide its failures behind `tail` or `tee`; use `set -o pipefail` in a pipeline.

The native adapter test needs the built gateway. In a fresh clone, run `npm run check:rust` first.

Install the hooks with `prek install`. If a fixer changes a file, stage the result and commit again. Before a change to terminal behaviour, the gateway, or a property, run `prek run --stage manual --all-files`.

### Prove a bug fix

When you fix a bug, check that its regression test fails without the fix:

```sh
npm run check:bug-fix -- --base origin/main
```

The command runs each changed test file three times with the fix and three times without it. It passes when every test passes with the fix and at least one fails an assertion without it. Uncommitted changes count. Tests that start the gateway need `npm run check:rust` first.

A refactor can fail this check with nothing wrong, so CI doesn't run it.

### Lint policy

[`oxlint.config.ts`](oxlint.config.ts) extends [`@cloudflare/oxlint-config`](https://www.npmjs.com/package/@cloudflare/oxlint-config). When you update the preset, turn on its new rules and fix their findings in the same change.

Fix findings instead of silencing them. Don't raise Fallow thresholds or exclude files. Test through the public API: don't export a helper, constant or wrapper only so a test can import it. Fallow's `test-only-exports` rule fails the check, and [`fallow-dead-code-baseline.json`](config/fallow-dead-code-baseline.json) lists the findings not yet fixed; don't add to it. Test any `Schema.declare` guard that checks less than its type claims against the real producer, as in [`sdk-release-contract.test.ts`](packages/pi-claude/test/sdk-release-contract.test.ts).

## Remove a test that adds no detection

[Fallow mutation testing](https://docs.fallow.tools) records which tests fail on each small code change, or _mutant_. A _unique detection_ is a mutant that only one test detects. After reading a test with no unique detection, you can remove it unless one of these holds:

- It's the regression test of a fixed defect or a property counterexample.
- It's the readable example of a contract that a property or large test covers.
- It's a property test, unless planted faults clear it.
- It's a boundary case that a property's generator doesn't draw.
- It checks behaviour mutants can't reach: a child process, a real terminal, the gateway binary, a type-level contract, or a user-facing error message.
- Only other candidates share its detections. Remove at most one of those.
- Its evidence is incomplete, unless planted faults clear it. Evidence is incomplete when a covering mutant timed out or broke the file, or `kill_matrix_complete` is `false`.
- Only another package's tests share its detections.

To clear a test with planted faults, break each behaviour it guards, one at a time, and run the package's tests. The test is cleared if other tests catch every fault it catches.

```sh
npm run mutation -- packages/pi-retry --kill-matrix --format json --quiet > .fallow/reports/pi-retry.json
# Remove the tests the rule allows. Then:
npm run mutation -- packages/pi-retry --kill-matrix --format json --quiet --compare /reports/pi-retry.json
npm run test:coverage
```

The `--compare` run must list no lost mutant, and coverage must not fall. Give every test a title that's unique in its file, because Fallow matches results to tests by title.

When a pull request removes a test under `packages/`, CI requires a tracked proof file under `test-removal-proof/<name>.json` added or updated in the same pull request. A renamed test counts as a removal and needs a proof entry. Name every removed test by `file` and `title`, and record `mutationCompare` (`lostMutants: 0`) and/or `plantedFaults`:

```json
{
  "removedTests": [
    {
      "file": "packages/pi-retry/test/index.test.ts",
      "title": "requests one retry when the timer reaches the reset",
      "mutationCompare": {
        "command": "npm run mutation -- packages/pi-retry --kill-matrix --format json --quiet --compare /reports/pi-retry.json",
        "lostMutants": 0
      },
      "plantedFaults": [
        {
          "fault": "skip scheduling retry when reset timer fires",
          "caughtBy": "packages/pi-retry/test/retry.test.ts: schedules retry at reset"
        }
      ]
    }
  ]
}
```

## Property tests

Property tests use `@hegeldev/hegel`. The pull request gate replays seed 12345. A nightly workflow uses a random seed and 2,000 cases. To reproduce a nightly failure, set `HEGEL_SEED` and `HEGEL_TEST_CASES` from the log and run `npm run test:properties` or `npm run test:properties:rust`.

- Before you fix the code, turn every counterexample into a regression test with an explicit example. Hegel's failure database is off.
- If the oracle or generator allows a state that can't occur, fix the property.
- Don't raise a timeout to fix a slow property. Make it cheaper.

### Terminal properties

[Bombadil](https://antithesishq.github.io/bombadil/terminal/) drives the real `pi` command in a terminal emulator. Specifications are `packages/<name>/test/bombadil/*.bombadil.ts`, run by the `test:bombadil*` scripts.

- A failing run prints its trace directory. Replay it with `bombadil terminal test --reproduce <trace>`.
- Traces take 150 to 300 MB each. When no run is active, run `rm -rf "$TMPDIR"/bombadil_terminal_*`.
- Run every suite when you upgrade `@earendil-works/pi-coding-agent`.

To check a new property, break the code it guards and confirm that the run fails.

## Verify behaviour in real Pi

Run the helper for what you changed.

- [verify-pi-retry](.agents/skills/verify-pi-retry/SKILL.md): resume or retry behaviour.

## Dependencies

- Run every Cargo command with `--locked`.
- Renovate updates npm lockfiles without installing dependencies. When Renovate or npm changes major version, or the `file:` overrides change, check that an npm update followed by lock file maintenance leaves no installed tree. Both lockfiles must pass the CI provenance check.
- For a Claude Agent SDK update, follow the [SDK upgrade steps](packages/pi-claude/docs/sdk-upgrade.md).
- To publish a gateway release or change its pin, follow the [gateway release steps](packages/pi-peers/docs/distribution.md).

## Naming

Use `pi-<word>` for the package, `/<word>` for the one slash command, `<word>_<action>` for model tools, `PI_<WORD>_<SETTING>` for environment variables, `pi-<word>.json` for agent-directory files, and `<word>` as the commit scope. Check a new command against Pi's built-in commands first. When you rename something saved in a session, settings, or the agent directory, keep reading the old name. Never rewrite or delete the user's old data.

## Pull requests

- Write commit messages as `type(scope): summary`, and keep each pull request to one change.
- For a user-visible change, update the command, menu or error where users need guidance. Update the root README or a linked procedure only when an existing task changes.
