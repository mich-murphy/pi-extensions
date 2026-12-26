# How requests, usage checks, and output filtering work

This page explains what `pi-claude` does around each request.

## Start Claude Code

Pi manages the conversation, approvals, tools, and retries. The extension doesn't load Claude Code's settings, `CLAUDE.md`, user hooks, MCP servers, or built-in tools.

To make sure that Claude Code uses your subscription, the extension removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, and the Bedrock, Vertex, and Foundry switches from its environment.

The extension passes Pi's session ID to Claude Code if the ID is a UUID, which it is by default. If you set a `--session-id` that isn't a UUID, Claude Code chooses a new ID for each request.

## Check usage limits

After a usage limit or the Extra Usage guard stops a turn, the extension checks your plan. It publishes the latest reset that applies to the model on Pi's `usage-limit` channel. If the check fails or finds no current limit, the extension publishes the reset from the request instead. If the request has none, it publishes an older reset that the check found. If there's no reset time at all, it publishes nothing.

While Extra Usage is off, the extension checks the plan again before it sends the next request. The following table shows what each result means:

| Result | What happens |
| --- | --- |
| A limit still blocks the model | The extension doesn't send the request. |
| No limit blocks the model, or the reset is more than two minutes old | The extension sends the request. |
| The check fails temporarily | The extension checks once more after a minute. If that check also fails temporarily, it sends the request. The guard still applies to that request. |
| The check fails permanently | The extension stops the turn with an error, and doesn't send the request. The next turn for that model goes ahead without a check, unless the extension has recorded another limit. The guard still applies to that turn. |

If another turn reaches a limit during a check, the extension checks again before it sends anything.

## Retry a request

To let Claude Code retry a request, set Pi's `retry.provider.maxRetries`. By default, Claude Code doesn't retry. Pi's automatic retry is separate.

## Finish announced work

Claude sometimes says it's starting something, and then ends its turn without doing it. If the end of a reply announces work and the reply has no question, the extension asks Claude whether it has started, before it ends the turn. If Claude starts the work, its tool calls are added to the same reply. If it answers in writing instead, that text is added.

The reply stays as it was if Claude has nothing to do, if the check fails, or if you cancel or queue a message before the check ends. Custom messages queued by extensions don't stop the check. If the check reaches a usage limit, the extension shows a warning.

This happens at most once for each message you send, and not in reply to an extension's custom message. It applies only in sessions with a user interface and available tools, so subagents and `pi -p` aren't affected.

The session never contains the check, but extensions that watch provider requests can see it. The reply's cost includes the check, but its token counts don't.

## Send images and thinking

Images must be JPEG, PNG, GIF, or WebP. The extension replaces other images with text notes.

The listed models use adaptive thinking. The extension doesn't send earlier thinking back to the model on later turns.

## Filter Bash output

The extension replaces `bash` output that looks like binary or long base64 data, and keeps the exit status. This applies to every provider, not only `claude`, and includes the structured `output` field.

The filter is best effort, and isn't a sandbox.

The extension also tells the model not to print executables, or raw binary or base64 data. If the available tools give access to a shell, including through `codemode`, it suggests alternatives.
