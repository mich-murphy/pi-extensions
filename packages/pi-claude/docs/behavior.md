# How requests, usage checks, and output filtering work

This page explains what `pi-claude` does around each request.

## Start Claude Code

Pi manages the conversation, approvals, tools, and retries. The extension doesn't load Claude Code's settings, `CLAUDE.md`, user hooks, MCP servers, or built-in tools.

To make sure that Claude Code uses your subscription, the extension removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, and the Bedrock, Vertex, and Foundry switches from its environment.

The extension passes Pi's session ID to Claude Code if the ID is a UUID, which it is by default. If you set a `--session-id` that isn't a UUID, Claude Code chooses a new ID for each request.

## Check usage limits

After a subscription limit stops a request, the extension checks your plan for the latest reset that applies to that model. If the check fails or finds no current limit, it uses the request's reset time instead, if available. Otherwise, it uses any older reset that the check found. Without a reset time, it can't continue automatically. The reset is tied to the failed request, not shared with other extensions.

While Extra Usage is off, the extension checks the plan again before it sends the next request. The following table shows what each result means:

| Result | What happens |
| --- | --- |
| A limit still blocks the model | The extension doesn't send the request. |
| No limit blocks the model, or the reset is more than two minutes old | The extension sends the request. |
| The check fails temporarily | The extension checks once more after a minute. If that check also fails temporarily, it sends the request. The guard still applies to that request. |
| The check fails permanently | The extension stops the turn with an error, and doesn't send the request. The next turn for that model goes ahead without a check, unless the extension has recorded another limit. The guard still applies to that turn. |

If another turn reaches a limit during a check, the extension checks again before it sends anything.

If Claude Code reports Extra Usage before you reach a plan limit, the extension stops the turn, but doesn't check the plan or schedule a continuation. The guard still applies to the next request.

## Continue after a subscription limit

In interactive and RPC sessions, the extension schedules a continuation only for a subscription-limit failure with a valid reset time. It doesn't ask for confirmation. It doesn't schedule a continuation for temporary network failures, ordinary rate limits, or requests rejected for another reason. Automatic continuation doesn't change the Extra Usage setting.

| Reset time | When the extension aims to continue |
| --- | --- |
| In the next 24 hours | Within 60 seconds after the reset, rounded up to the next minute. |
| Now or up to two minutes ago | In one to two minutes. |
| Otherwise | It doesn't continue. Send a message after the reset. |

The original turn must finish settling, and Pi must be idle with no queued input. If the automatic continuation hits another subscription limit, the extension leaves the failure visible and waits for your next prompt instead of continuing again.

The failed reply stays in the transcript, but the extension omits it from model context when scheduling a continuation. Cancelling doesn't undo that omission. The continuation adds a visible marker, which is also kept out of model context.

A new prompt or agent run, a change to a different model, or navigation to another point in the session cancels the wait. Selecting the same model leaves the wait in place. Aborting settlement, reloading, switching sessions, or quitting also cancels the wait. Waits aren't saved.

Run `/claude resume` to check the setting. It defaults to on. Run `/claude resume off` to cancel a wait and save the off setting for the current session, or `/claude resume on` to turn it back on. Reopening a session honors its saved setting, including an off setting saved by `pi-retry`. A new session or fork starts on. If saving fails, Pi tells you; the change lasts until you reload or reopen the session.

Print and JSON modes don't wait or start a continuation. They report the reset even if automatic continuation is off. In print mode, standard error shows `Usage limit resets at` followed by an ISO timestamp. In JSON mode, look for an `entry_appended` event with `entry.type` set to `custom`, `entry.customType` set to `claude-resume`, and the epoch time in milliseconds in `entry.data.resetsAt`.

## Retry a request

To let Claude Code retry a request, set Pi's `retry.provider.maxRetries`. By default, Claude Code doesn't retry. Pi manages its own retries for temporary provider errors. Automatic continuation after a subscription reset is separate.

## Send images and thinking

Images must be JPEG, PNG, GIF, or WebP. The extension replaces other images with text notes.

The listed models use adaptive thinking. The extension doesn't send earlier thinking back to the model on later turns.

## Filter Bash output

The extension replaces `bash` output that looks like binary or long base64 data, and keeps the exit status. This applies to every provider, not only `claude`, and includes the structured `output` field.

The filter is best effort, and isn't a sandbox.

The extension also tells the model not to print executables, or raw binary or base64 data. If the available tools give access to a shell, including through `codemode`, it suggests alternatives.
