# Pi extensions

Extensions for the [Pi coding agent](https://pi.dev/).

## Install

Install every extension in this repository:

```sh
pi install git:github.com/mich-murphy/pi-extensions
```

Then restart Pi or run `/reload`. The extensions need Node.js 22 or later.

To load only some of them, edit the package entry in `~/.pi/agent/settings.json` and list the extensions you want:

```json
{
  "packages": [
    {
      "source": "git:github.com/mich-murphy/pi-extensions",
      "extensions": ["packages/pi-vim/index.ts", "packages/pi-feedback/index.ts"]
    }
  ]
}
```

You can also switch individual extensions on and off with `pi config`.

## Packages

| Package | What it does | Requires |
| --- | --- | --- |
| [pi-claude](packages/pi-claude) | Runs Claude models through your Claude Code subscription | Claude Code, signed in |
| [pi-retry](packages/pi-retry) | Continues a session when a usage limit resets or a transient failure clears | |
| [pi-coffee](packages/pi-coffee) | Keeps macOS awake while Pi is working | macOS |
| [pi-skills](packages/pi-skills) | Switches skills and instruction files on or off without deleting them | |
| [pi-vim](packages/pi-vim) | Adds Vim keys to the prompt editor | |
| [pi-scrollback](packages/pi-scrollback) | Keeps your prompt visible while you scroll back through history | Fullscreen mode |
| [pi-peers](packages/pi-peers) | Lets live Pi sessions message each other | Shared local gateway; reviewed `/peers setup`, optional mTLS peer; fresh acquisition awaits a published trusted pin |
| [pi-feedback](packages/pi-feedback) | Records harness friction that agents report and failed tool calls in a local ledger | |
| [pi-checks](packages/pi-checks) | Runs the repository's prek pre-commit hooks on files Pi edited, and sends failures back to Pi | prek on `PATH` |

## Web search and fetch

Pi's native MCP support can search the web and fetch pages through Exa and Parallel. Add these entries to `~/.pi/agent/mcp.json`:

```json
{
  "mcpServers": {
    "exa": {
      "url": "https://mcp.exa.ai/mcp?login&tools=web_search_exa,web_fetch_exa",
      "exposure": "codemode",
      "description": "Exa web search and page fetch. For documentation or release notes, pass maxCharacters of about 10000 to web_fetch_exa."
    },
    "parallel": {
      "url": "https://mcp.parallel.ai/mcp?login&tools=web_search,web_fetch",
      "exposure": "codemode",
      "description": "Parallel web search and page fetch."
    }
  }
}
```

Or add both servers from the shell instead of editing the file:

```sh
pi mcp add exa --url 'https://mcp.exa.ai/mcp?login&tools=web_search_exa,web_fetch_exa' \
  --exposure codemode \
  --description 'Exa web search and page fetch. For documentation or release notes, pass maxCharacters of about 10000 to web_fetch_exa.'
pi mcp add parallel --url 'https://mcp.parallel.ai/mcp?login&tools=web_search,web_fetch' \
  --exposure codemode --description 'Parallel web search and page fetch.'
```

To sign in, run `pi mcp login exa` and `pi mcp login parallel`. Pi opens your browser for OAuth and stores tokens in `~/.pi/agent/mcp-auth.json`. To use either server without signing in, remove `login&` from its URL (keep `?tools=…`) and skip its login command. Keyless users share a free rate limit on each server.

With `codemode` exposure, the model discovers the tools before calling either server from a script; the script can filter results before they enter the model's context. If you want the model to call Exa's tools without codemode, set Exa's exposure to `direct` instead. When using `web_fetch_exa` for documentation or release notes, pass `maxCharacters` of about 10,000.

Run `/reload` in an open Pi session, then check both connections with `/mcp`. If a server still needs sign-in, select it there or rerun its login command.

### Migrate from pi-web

Before updating, run `/logout` in Pi and select `pi-web-exa`, `pi-web-parallel` and `pi-web-brave` in turn if you have stored keys for them. Then set up the MCP servers above. There is no Brave replacement in this setup.

If a subagent has a tool allowlist, replace the old web tool names with `mcp__exa__web_search_exa`, `mcp__exa__web_fetch_exa`, `mcp__parallel__web_search` and `mcp__parallel__web_fetch`. Keep `codemode` in the allowlist to call servers with `codemode` exposure.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md), including [why the quality gates are set where they are](CONTRIBUTING.md#why-these-gates). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
