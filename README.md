# Pi extensions

Extensions for the [Pi coding agent](https://pi.dev/).

## Install

Use Node.js 22.19 or later on 22.x, or Node.js 24 or later. Run:

```sh
pi install git:github.com/mich-murphy/pi-extensions
```

Then restart Pi or run `/reload`. To turn individual extensions on or off, run `pi config`.

## Packages

| Extension | Start here |
| --- | --- |
| [pi-claude](packages/pi-claude/README.md) | Sign in to Claude Code, then use `/model` |
| [pi-retry](packages/pi-retry/README.md) | `/retry off` cancels a pending retry |
| [pi-coffee](packages/pi-coffee/README.md) | Prevents idle sleep on macOS; `/coffee off` disables it |
| [pi-diagrams](packages/pi-diagrams/README.md) | Fits Mermaid diagrams to narrow panes. Interactive and RPC sessions may request one redraw per prompt. |
| [pi-skills](packages/pi-skills/README.md) | `/skills` toggles skills and instructions. It isn't a sandbox. |
| [pi-vim](packages/pi-vim/README.md) | Press `Esc` for Normal mode; `/vim off` restores Pi keys |
| [pi-scrollback](packages/pi-scrollback/README.md) | Shows the prompt while scrolling back in fullscreen mode |
| [pi-peers](packages/pi-peers/README.md) | `/peers setup` starts guided setup |
| [pi-feedback](packages/pi-feedback/README.md) | `/feedback <reason>` files a report; `/feedback off` stops recording |
| [pi-search](packages/pi-search/README.md) | Searches the current branch after compaction; `/search off` disables it |
| [pi-herdr](packages/pi-herdr/README.md) | Discover tools with `await api("herdr")` in `codemode`; close only objects you created unless asked |

From a checkout, run `node --experimental-strip-types packages/pi-feedback/cli.ts --help`. Replace `--help` with `triage --help` to review side effects before running triage.

## Add web search and fetch

To add Exa and Parallel as MCP servers, run:

```sh
pi mcp add exa --url 'https://mcp.exa.ai/mcp?login&tools=web_search_exa,web_fetch_exa' \
  --exposure codemode \
  --description 'Exa web search and page fetch. For documentation or release notes, pass maxCharacters of about 10000 to web_fetch_exa.'
pi mcp add parallel --url 'https://mcp.parallel.ai/mcp?login&tools=web_search,web_fetch' \
  --exposure codemode --description 'Parallel web search and page fetch.'
pi mcp login exa
pi mcp login parallel
```

To skip sign-in, remove `login&` from the URL and skip the login command. Then run `/reload` and check `/mcp`.

A subagent with a tool allowlist needs `codemode` and the `mcp__exa__*` and `mcp__parallel__*` tools.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
