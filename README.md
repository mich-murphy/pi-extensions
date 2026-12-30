<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="docs/images/header-narrow.svg">
  <img src="docs/images/header.svg" alt="Pi extensions">
</picture>
</h1>

These extensions add models, editing, and messaging between sessions to the [Pi coding agent](https://pi.dev/). Install them together, and turn off the ones that you don't want. The package also includes [`@gotgenes/pi-subagents`](https://www.npmjs.com/package/@gotgenes/pi-subagents).

## How it works

The following diagram shows when each extension helps:

<picture>
  <source media="(max-width: 1150px)" srcset="docs/images/extensions-narrow.svg">
  <img src="docs/images/extensions.svg" alt="Before a prompt: pi-vim, pi-skills. While Pi works: pi-claude, pi-retry, pi-coffee, pi-herdr, pi-peers, pi-subagents, pi-feedback. Looking back: pi-scrollback, pi-search.">
</picture>

**Figure 1.** The stages show where each extension is most useful, and you can turn any of them off.

`pi-peers` sends messages between sessions, even on different machines. The following diagram shows the path that a message takes:

<picture>
  <source media="(max-width: 1150px)" srcset="docs/images/peers-narrow.svg">
  <img src="docs/images/peers.svg" alt="A session sends a message to its gateway, which passes it over Tailscale to a gateway and session on another machine.">
</picture>

**Figure 2.** Local sessions share a gateway, and the receiving gateway decides who can send.

## Get started

Before you begin, install Git, Pi 1.10.0 or later, and one of these Node.js versions: 22.19 or later on 22.x, or 24 or later.

1. Install the extensions:

   ```sh
   pi install git:github.com/mich-murphy/pi-extensions
   ```

2. Restart Pi, or run `/reload`.
3. Optional: To turn individual extensions on or off, run `pi config`.

## Use an extension

The following table gives you one thing to try with each extension:

| Extension | Try this first |
| --- | --- |
| [`pi-claude`](packages/pi-claude/README.md) | Sign in to Claude Code, and then run `/model`. |
| [`pi-coffee`](packages/pi-coffee/README.md) | To stop Pi from keeping macOS awake, run `/coffee off`. |
| [`pi-continue`](packages/pi-continue/README.md) | To let Pi continue unfinished work, sign in with `/login radius`, and then run `/continue on`. |
| [`pi-feedback`](packages/pi-feedback/README.md) | To report a problem, run `/feedback REASON`. Replace `REASON` with a short description, and leave out secrets. |
| [`pi-herdr`](packages/pi-herdr/README.md) | Inside Herdr, ask Pi to use `codemode` to show the layout. |
| [`pi-peers`](packages/pi-peers/README.md) | To start guided setup, run `/peers setup`. |
| [`pi-retry`](packages/pi-retry/README.md) | To cancel a pending retry, run `/retry off`. |
| [`pi-scrollback`](packages/pi-scrollback/README.md) | In fullscreen mode, scroll back. |
| [`pi-search`](packages/pi-search/README.md) | To turn off history search, run `/search off`. |
| [`pi-skills`](packages/pi-skills/README.md) | To choose skills, run `/skills`. This isn't a sandbox. |
| [`pi-subagents`](packages/pi-subagents/README.md) | Ask Pi to start a subagent from `codemode`, and then run `/subagents`. |
| [`pi-vim`](packages/pi-vim/README.md) | For Normal mode, press <kbd>Esc</kbd>. |

## Repository layout

The following table shows where to find the main files:

| Path | Contents |
| --- | --- |
| `packages/` | One directory for each extension, and the code that they share |
| `docs/` | Guides that cover more than one extension |
| `config/` | Settings for the checks |
| `scripts/` | Checks and development tools |

## Learn more

- [Add web search and fetch](docs/web-search.md)
- [Contribute](CONTRIBUTING.md)
- [Report a vulnerability](SECURITY.md)

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](LICENSE). The font in the diagrams uses the [SIL Open Font License](docs/images/LICENSE-Monaspace.txt).
