# Inspect subscription allowance

`/claude usage` shows the remaining allowance and reset times through the SDK usage API, without a model prompt.

After Launch and Doctor, run `"$H" commands --evidence "$E"`. After status, the RPC client sends `/claude usage`.

- `usage-discover`: the command is listed.
- `usage-notify`: `usage-notification.txt` has remaining percentages and reset times, and `commands.jsonl` pairs the action with the notification.
- `usage-safety`: the output shows `Extra usage: disabled` before any live prompt.

Missing authentication, unavailable limits, or a timeout isn't a pass. Report the unmet precondition, and don't sign in. Zero allowance still passes this journey but blocks live prompts.

- The usage call reaches the network, so it isn't an offline test.
- Reset times follow the process locale. After the reset, refresh before you retry.
- Never turn on extra usage, use an API key, or switch to a billed provider to pass.
