<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-herdr-header-narrow.svg">
  <img src="../../docs/images/pi-herdr-header.svg" alt="pi-herdr">
</picture>
</h1>

`pi-herdr` lets you ask Pi to inspect and control [Herdr](https://herdr.dev) workspaces, tabs, panes, and coding agents.

## How it works

When Pi runs inside Herdr, the extension adds Herdr tools that the model calls from `codemode` scripts. Outside Herdr, it adds no tools.

When a session starts, the extension turns on `codemode` if Pi has registered it, even with `--no-builtin-tools`. If `codemode.mode` is `"only"`, the extension doesn't do this. To turn on `codemode` yourself, start Pi with `pi --tools +codemode`.

## Get started

Before you begin, make sure that your Herdr server uses local socket protocol 22 or later. After you upgrade Herdr, a server that's still running can use an older protocol.

1. [Install the Pi extensions](../../README.md#get-started).
2. Start Pi in a Herdr pane.
3. Ask Pi for the layout. For example, enter `Use codemode to show my Herdr layout`.

## Start and prompt an agent

**Warning:** The extension doesn't ask you to confirm before Pi reads or closes panes, sends keys, runs commands, or prompts agents. These actions can change files or start other work, so name the target in your request.

To start an agent and give it work, ask Pi to do the following:

1. Start the agent in an idle shell pane.
2. Wait for the agent's status to become `idle`, with a time limit. Without a limit, the wait has no deadline.
3. If the agent becomes idle, send it your prompt. Otherwise, report the problem.

The extension tells the model to close only the workspaces, tabs, and panes that it created, unless you ask it to close others. It doesn't enforce this. New tabs and panes don't take focus by default.

## Limitations

- A script gets at most 512 KiB of text from each read. If Herdr or the extension cuts a read short, `read.truncated` is `true`. A read might cover only recent output, even if it's `false`.
- There are no dedicated tools to start, stop, or manage the Herdr server.

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
