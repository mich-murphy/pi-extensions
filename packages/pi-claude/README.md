<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-claude-header-narrow.svg">
  <img src="../../docs/images/pi-claude-header.svg" alt="pi-claude">
</picture>
</h1>

`pi-claude` runs Claude models in Pi on your Claude Code subscription, through the Claude Agent SDK. It's experimental. For cache-sensitive or API-billed work, use Pi's `anthropic` provider instead.

## How it works

The following diagram shows a turn that uses one tool. `pi-claude` passes each step between Pi and Claude through Claude Code:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/claude-turn-narrow.svg">
  <img src="../../docs/images/claude-turn.svg" alt="Pi sends a prompt. Claude asks for a tool. Pi runs the tool and returns the result. Claude answers.">
</picture>

**Figure 1.** Claude asks for a tool, but only Pi runs it.

The extension doesn't load your Claude Code settings, `CLAUDE.md`, hooks, or MCP servers.

## Get started

**Warning:** If your account allows Extra Usage, Claude can charge you for a request before the extension stops the turn. This can happen when you reach your plan's limit, or when you use a model that your plan doesn't include. For example, [some plans don't include Fable](https://support.claude.com/en/articles/15424964-claude-fable-models-on-your-plan). To prevent these charges, turn off usage credits in your Claude account.

Before you begin, install Claude Code 2.1.317 or later. Put `claude` on your `PATH`, or [set its path](docs/configuration.md#set-environment-variables).

1. [Install the Pi extensions](../../README.md#get-started).
2. Sign in to Claude Code. If `claude` isn't on your `PATH`, use its full path in this command:

   ```sh
   claude auth login
   ```

3. In Pi, run `/model`, search for `Agent SDK`, and select a model from the `claude` provider.

## Check your usage

To see the remaining allowance and reset time for each usage window that Claude reports, run `/claude usage`.

## Continue after a subscription limit

In an interactive or RPC session, `pi-claude` can continue the failed turn automatically when a reported subscription limit resets. Run `/claude resume` to check whether this is on. It defaults to on and doesn't ask for confirmation.

Run `/claude resume off` to cancel the wait and turn off automatic continuation for this session. Run `/claude resume on` to turn it back on. [Learn when a turn can resume](docs/behavior.md#continue-after-a-subscription-limit).

## Allow or block Extra Usage

**Warning:** Extra Usage is pay-as-you-go billing.

By default, the extension stops a turn when Claude Code reports Extra Usage. To continue before your plan resets, run `/claude extra-usage on`, and then send a message. Your account must also allow Extra Usage.

If Claude Code reports Extra Usage before you reach a plan limit, waiting for a reset doesn't help. Switch to a model that your plan includes, or allow Extra Usage. While it's blocked, each new attempt can still be charged for one request.

To block it again, run `/claude extra-usage off`. To check the current setting, run `/claude extra-usage`. These commands don't change your account's billing settings.

If you reload or restart Pi, or start or switch sessions, the extension goes back to [your environment variables](docs/configuration.md#set-environment-variables). If `PI_CLAUDE_ALLOW_EXTRA_USAGE` is `1`, this can allow Extra Usage again.

## Limitations

- Pi shows a cost of zero, even if Claude charges you for Extra Usage.
- You can't turn off thinking for the listed models.

## Troubleshoot

To check which versions of Claude Code and the Agent SDK you're using, run `/claude status`. For error messages, see [Troubleshoot `pi-claude`](docs/troubleshoot.md).

## Learn more

- [Configure `pi-claude`](docs/configuration.md)
- [How requests, usage checks, and output filtering work](docs/behavior.md)
- [Capture error diagnostics](docs/diagnostics.md)
- [Upgrade the SDK (for maintainers)](docs/sdk-upgrade.md)

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
