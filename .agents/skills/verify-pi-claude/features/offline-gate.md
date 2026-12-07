# Offline replacement for blocked live stages

Use this only when `all` exits 2 because the account has no allowance left or paid extra usage is on. It never replaces a stage that failed with exit 1, and it's never live success.

1. In the same `all` run, doctor, catalog, status, usage, metadata, and usage-limit passed, and no stage failed.
2. On macOS, from the checkout under test, this exits 0:

   ```sh
   PI_CLAUDE_PATH=/absolute/path/to/claude npm run test:claude-offline-gate
   ```

   Without `PI_CLAUDE_PATH`, it uses `claude` on `PATH`.

Put both results and the blocked stage names in the pull request.

The command runs every `packages/pi-claude/test/*-properties.test.ts` file and `sdk-offline-siblings.test.ts` at seed 12345. It fails if `sandbox-exec` or Claude Code is missing. Three properties run the installed SDK and real Claude Code under `sandbox-exec` with an empty HOME, a dummy key, and a loopback Messages fixture:

- **Live**: for all five models, the outbound model, streamed text, `num_turns == 1`, and intact deferred `contract_probe`, `read`, and `bash` calls. `bash` never runs.
- **Recovery**: a hook rejection and an invalid tool JSON block each persist a reserved call and error result before the next query. The corrected tool runs once.
- **Cache**: breakpoints sit only at the expected positions, earlier content is unchanged, and each turn makes one Messages request.

It leaves these unverified until a full `all` passes: real model choices, served models and limits, cache read shares, subscription authentication, Pi print and JSON modes, and requests to other hosts. It doesn't write `sdk-release-contract.json`, so an SDK pin change still needs a live `npm run test:claude-upgrade`.
