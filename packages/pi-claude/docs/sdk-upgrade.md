# Upgrade the SDK

Run these steps on a workstation with a Claude subscription. Keep `@anthropic-ai/claude-agent-sdk` pinned to an exact version. Never edit `sdk-release-contract.json` by hand.

1. Install the exact version:

   ```sh
   npm install @anthropic-ai/claude-agent-sdk@<version> --save-exact -w packages/pi-claude
   ```

2. Sign in to Claude Code.
3. Run `npm run test:claude-upgrade`. It checks streaming, deferred tools, and every model in `models.ts`. If a model differs, fix `models.ts`. On success, it rewrites `sdk-release-contract.json`.
4. Commit the attestation with the pin change.
5. Run `npm run check`.
6. Put the live result in the pull request.

## If a usage limit blocks the live gate

Wait for the window shown by `/claude usage`. Don't call the upgrade verified. To check model metadata without a prompt, run:

```sh
npm run test:live -- --testNamePattern="model metadata"
```

## If the account blocks the skill's live stages

The [verification skill](../../../.agents/skills/verify-pi-claude/SKILL.md) refuses its `live`, `recovery`, and `cache` stages when Extra Usage is on or the allowance is exhausted. On macOS, run the offline gate instead:

```sh
PI_CLAUDE_PATH=/absolute/path/to/claude npm run test:claude-offline-gate
```

It doesn't write the attestation, so step 3 still applies. See the [offline gate page](../../../.agents/skills/verify-pi-claude/features/offline-gate.md).
