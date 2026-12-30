# Upgrade the SDK

This page is for maintainers. It explains how to upgrade the Claude Agent SDK, and what the offline checks cover.

## Upgrade and check offline

Before you begin, [set up the repository](../../../CONTRIBUTING.md#set-up). You need access to the npm registry. The offline checks use `sandbox-exec` on macOS and `bwrap` on Linux to block the network.

1. From the root of the checkout, install the new version. Replace `SDK_VERSION` with the exact version:

   ```sh
   npm install "@anthropic-ai/claude-agent-sdk@SDK_VERSION" --save-exact -w packages/pi-claude
   ```

2. Review the changes to `packages/pi-claude/package.json` and `package-lock.json`.
3. Fetch the matching Claude Code build, and run the offline checks:

   ```sh
   claude="$(node --experimental-strip-types scripts/fetch-claude-cli.ts ./claude-cli)" &&
     PI_CLAUDE_PATH="$claude" npm run test:claude-offline-gate
   ```

4. Run every check:

   ```sh
   npm run check
   ```

## What CI checks offline

CI checks the exact SDK version, the lock file, and the empty platform packages. It downloads the matching Claude Code build, and verifies its checksum against the SDK manifest. It then runs the SDK and Claude Code against a local stand-in for the Anthropic API. See the [offline checks](../test/sdk/offline-gate.native.ts) and the [CI workflow](../../../.github/workflows/ci.yml).

## Check with a live account

The offline checks can't verify that the service offers a model, that you can sign in with a subscription, or that real tool calls work.

**Warning:** The live tests send requests to Claude. They use your allowance, and can cost money if your account allows Extra Usage.

This check is optional. To run it, use the following command on a computer that's signed in to Claude Code:

```sh
npm run test:live
```

To check the usage endpoint, run `/claude usage` in Pi.
