# Inspect versions and routing

`/claude status` shows the Agent SDK, the installed Claude Code path and version, the minimum version, and model routing, without a prompt.

After Launch, Doctor, and Catalog, with `claude --version` working, run `"$H" commands --evidence "$E"`. The RPC client checks `get_state` for the provider and no session file, finds the command through `get_commands`, and sends `/claude status`.

- `status-discover`: the command is listed.
- `status-notify`: `commands.jsonl` has an `extension_ui_request` `notify` with `Agent SDK:`, `Claude Code path:`, `Installed Claude Code:`, `Claude Code expected by the Agent SDK:`, and all five model IDs.

Keep `commands.command.json`, `commands.jsonl`, stderr, exit, and results. This action also drives [usage](usage.md). Report each separately.

- Print and JSON modes have no UI, so exit 0 there without a notification isn't success.
- RPC proves the notification, not terminal rendering.
- A newer installed Claude Code can suggest an update. That doesn't mean the pinned SDK is broken.
