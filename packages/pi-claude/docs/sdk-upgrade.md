# Upgrade the SDK

Keep `@anthropic-ai/claude-agent-sdk` pinned to an exact version.

## What CI checks offline

CI fetches the Claude Code build that ships with the installed SDK, verifies its SHA-256 checksum against the SDK manifest, and runs the `pi-claude` suite with `PI_CLAUDE_OFFLINE_GATE=1` against a local fake Anthropic API inside a network-less jail.

The offline gate checks:

- Exact `package.json` pin, lockfile entry, empty platform binary stubs, and Claude Code binary version matching `claudeCodeVersion`.
- Model metadata from `supportedModels()`, `modelObserver` limits, outbound canonical model IDs, `max_tokens`, and reasoning or effort parameters.
- Streaming text, deferred tool calls, validation recovery, prompt cache breakpoints, host isolation, and zero-retry wire behaviour.

## Run the offline gate locally

1. Install the exact SDK version:

   ```sh
   npm install @anthropic-ai/claude-agent-sdk@<version> --save-exact -w packages/pi-claude
   ```

2. Fetch the matching Claude Code binary and run the offline gate:

   ```sh
   claude="$(node --experimental-strip-types scripts/fetch-claude-cli.ts ./claude-cli)"
   PI_CLAUDE_PATH="$claude" npm run test:claude-offline-gate
   ```

3. Run `npm run check`.

On macOS, the offline harness jails Claude Code with `sandbox-exec`. On Linux, it uses `bwrap --unshare-net`.

## What still needs a live account

Offline verification covers the SDK and Claude Code wire contract, not live Anthropic services. A signed-in Claude account is still needed to verify:

- Anthropic API acceptance of configured model IDs.
- Subscription OAuth 2.0 authentication and the `/claude usage` endpoint.
- Real model tool-calling behaviour.
- Legacy `claude-haiku-4-5` in `supportedModels()`.

Run `npm run test:live` as an optional periodic check on a machine signed in to Claude Code.
