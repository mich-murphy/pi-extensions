# Troubleshoot `pi-claude`

Before you send `continue` after an error, review the completed tool calls and file changes. Don't repeat commands that have side effects.

The following table lists each problem and what to do:

| Problem | What to do |
| --- | --- |
| Claude Code "is too old" | Run `claude update`, and then run `/claude status` to check the version. If you set `PI_CLAUDE_PATH`, update that copy of Claude Code. |
| You reach a usage limit | To see when it resets, run `/claude usage`. |
| "The response stream was interrupted" | If automatic retry is on, let Pi retry. |
| "Claude kept going without Pi" | Pi doesn't retry this error. Review the completed work, and then send `continue`. Failure records call this error `internal-continuation`. |
| "This session's folder is missing or unreadable" | From a directory that exists, run `pi --fork SESSION_FILE`. This starts a new session and keeps the original. Replace `SESSION_FILE` with the path to the `.jsonl` session file. |
| A saved model is missing from the picker | Your settings might name a removed ID, such as `claude-5.5-opus` or `claude-opus`. Set `defaultProvider` to `claude` and `defaultModel` to an ID that `pi --list-models claude` lists for the `claude` provider, and then run `/reload`. |
| `Tool pi_claude_sdk_validation_error not found` in a child session | No action is needed. The rejected call didn't run, and the model gets the correction when the extension replays the conversation. |
| An unexpected SDK error | Run `/claude status`, and review the completed work. If it's safe to go on, send `continue`. |

`/claude status` shows the Agent SDK and Claude Code versions, and which version answered for each model. `/claude` does the same.

To investigate a failure without raw SDK output, [capture failure records](diagnostics.md#capture-failure-records).
