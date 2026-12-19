# Pi extensions

Extensions for the [Pi coding agent](https://pi.dev/).

## Install

The extensions need Node.js 22.18 or later. Run:

```sh
pi install git:github.com/mich-murphy/pi-extensions
```

Then restart Pi or run `/reload`. To turn individual extensions on or off, run `pi config`.

## Packages

| Package | What it does | Requires |
| --- | --- | --- |
| [pi-claude](packages/pi-claude) | Runs Claude models through your Claude Code subscription | Claude Code, signed in |
| [pi-retry](packages/pi-retry) | Continues a session when a usage limit resets or a transient failure clears | |
| [pi-coffee](packages/pi-coffee) | Keeps macOS awake while Pi is working | macOS |
| [pi-diagrams](packages/pi-diagrams) | Fits Mermaid diagrams into narrow terminal panes | |
| [pi-skills](packages/pi-skills) | Turns skills and instruction files on or off without deleting them | |
| [pi-vim](packages/pi-vim) | Adds Vim keys to the prompt editor | |
| [pi-scrollback](packages/pi-scrollback) | Keeps your prompt visible while scrolling back | Fullscreen mode |
| [pi-peers](packages/pi-peers) | Lets live Pi sessions message each other | Tailscale for remote links |
| [pi-feedback](packages/pi-feedback) | Records reported harness friction and failed tool calls in a local ledger | |
| [pi-search](packages/pi-search) | Lets the agent search the session's history after compaction | After compaction; `/search off` disables it |
| [pi-herdr](packages/pi-herdr) | Controls Herdr workspaces, tabs, panes, and coding agents via `codemode` | Inside Herdr (`HERDR_ENV=1`) |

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
