# `pi-search`

Lets the agent search the current session's full history after compaction, including details the compaction summary left out.

## Load search

The root package doesn't load this extension. From a checkout with dependencies installed, run `pi -e ./packages/pi-search/index.ts`. Use `/search` to toggle it in that session.

For the paired model comparison, see [History benchmark](docs/benchmark.md).

## Commands

| Command | Effect |
| --- | --- |
| `/search` | Toggles history search for this session. |
| `/search on` | Turns history search on. This is the default. The tools appear once the active branch has a compaction. |
| `/search off` | Turns history search off and withdraws the tools from the model. |

The session file stores the setting, so it survives reopening, `/reload`, compaction, and `/tree`. A new session, fork, or clone starts with search on. If saving fails, the command says so and applies the setting until Pi reopens the session.

## Tools

| Tool | Effect |
| --- | --- |
| `search_history` | Ranks the parts of the active branch by relevance to a query and shows the top hit at length. Accepts keywords, `"exact strings"`, or `/regex/flags`. |
| `read_history` | Reads whole entries around an entry ID that `search_history` returned. |

Both tools are read-only, belong to the `history` namespace, and return structured output for `codemode` scripts alongside their text output. They search only the active branch of the current session, including entries summarised away by compaction. They don't read other sessions, subagent sessions, or files.

## Behaviour

The tools are declared to the model only while search is on and the active branch has a compaction, so sessions that never compact pay nothing for them. The extension checks this at session start, after each compaction, and after `/tree` navigation, which can also withdraw the tools. While the tools are declared, the extension builds the search index in the background in 8 ms slices.

The extension adds no prompt rules and doesn't change the compaction summary. The tool descriptions say how to use the tools; they don't tell the agent when to search.

## Limitations

- A regular expression with nested or bounded wildcards, such as `/.{0,75}(a|b)/`, can take a few hundred milliseconds on a large session.
- The index lives in memory and is rebuilt after a restart or `/reload`.
- Excerpts, linked previews, and reads have size limits measured in UTF-16 code units. If a limit falls inside a surrogate pair, neither half is shown.
