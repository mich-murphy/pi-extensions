# Add web search and fetch

Pi can search the web and fetch pages through two Model Context Protocol (MCP)
servers, Exa and Parallel.

## Add the servers

1. Add both servers. If you don't want to sign in, first remove `login&` from
   each URL:

   ```sh
   pi mcp add exa --url 'https://mcp.exa.ai/mcp?login&tools=web_search_exa,web_fetch_exa' \
     --exposure codemode \
     --description 'Exa web search and page fetch. For documentation or release notes, pass maxCharacters of about 10000 to web_fetch_exa.'
   pi mcp add parallel --url 'https://mcp.parallel.ai/mcp?login&tools=web_search,web_fetch' \
     --exposure codemode --description 'Parallel web search and page fetch.'
   ```

2. If you kept `login&` in the URLs, sign in to each server:

   ```sh
   pi mcp login exa
   pi mcp login parallel
   ```

3. In Pi, run `/reload`.
4. To check that both servers are connected, run `/mcp`.

## Give a subagent access

If a subagent has a tool allowlist, add `codemode`, `mcp__exa__*`, and
`mcp__parallel__*` to it.
