# Upgrade the SDK

## What CI checks offline

CI checks the exact SDK pin, lockfile and empty platform stubs. It fetches the matching Claude Code build, verifies its checksum against the SDK manifest, and exercises the SDK and CLI against a local fake Anthropic API without external network access. See the [offline gate](../test/offline-sdk-gate.ts) and [CI setup](../../../.github/workflows/ci.yml).

## Run the offline gate locally

Installing the SDK and fetching the CLI require registry access. The gate itself uses `sandbox-exec` on macOS and `bwrap --unshare-net` on Linux.

1. From the root of the checkout, replace `SDK_VERSION` with the exact version to install. Review the changes to `packages/pi-claude/package.json` and `package-lock.json`.

   ```sh
   version=SDK_VERSION
   npm install "@anthropic-ai/claude-agent-sdk@$version" --save-exact -w packages/pi-claude
   ```

2. Fetch the CLI build that matches the installed SDK, then run the gate:

   ```sh
   claude="$(node --experimental-strip-types scripts/fetch-claude-cli.ts ./claude-cli)" &&
     PI_CLAUDE_PATH="$claude" npm run test:claude-offline-gate
   ```

3. Run `npm run check`.

## What still needs a live account

The offline gate can't verify service-side model availability, subscription authentication, or real tool calls. For an optional check that sends requests, run `npm run test:live` on a machine signed in to Claude Code. To check the subscription usage endpoint, run `/claude usage` separately.
