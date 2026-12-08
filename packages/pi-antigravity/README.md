# `pi-antigravity`

Adds an `antigravity` tool that hands a whole coding task to Google's Antigravity agent. Antigravity runs the task with its own tools and your Antigravity sign-in, so it uses your Google AI plan's quota.

## Requirements

- The Antigravity command-line tool, `agy`, on your `PATH`, or `PI_ANTIGRAVITY_PATH` set to its executable. To install it, follow [Get started](https://antigravity.google/docs/getting-started/).
- A signed-in `agy`. Run `agy` once in a terminal and sign in, or run `agy acp --login`.

## Usage

Ask Pi to give a task to Antigravity or Gemini, for example, "Ask Antigravity to add tests for the parser." Pi calls the `antigravity` tool with the whole task. The tool:

1. Starts `agy acp` in the session's working directory.
2. Sends the task as one prompt.
3. Streams Antigravity's steps and reply into the tool result.
4. Stops `agy` when the task ends or you cancel it.

When Antigravity asks to run a command or change a file, Pi shows its options in a dialog. Your Antigravity permission rules still apply, so actions they already allow or deny don't prompt. Without a UI, such as in print mode, the tool rejects each request.

| Variable | Effect |
| --- | --- |
| `PI_ANTIGRAVITY_PATH` | Path to the `agy` executable. Default `agy`. |

## Terms

Section 6 of the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms/), updated on December 1, 2026, permits "calling it as a tool or subagent from another harness" when the Antigravity harness is unmodified. It prohibits using the harness "as a raw model proxy for an external agent loop." This tool runs the unmodified `agy acp` with its own agent loop, tools, and sign-in, and never reads its credentials.

To use Gemini as Pi's own model, use Pi's `google` provider with a Gemini API key instead.

## Limitations

- Each call starts a new Antigravity session. Antigravity doesn't see Pi's conversation, so the task must stand alone.
- The tool returns Antigravity's reply text and a list of its steps. It doesn't return Antigravity's thoughts or full diffs.
