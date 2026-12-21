# `pi-search`

Lets the agent search the current session's full history after compaction, including details the compaction summary left out.

The root package enables search by default. You don't need to load it separately. Use `/search off` to disable it for the session, even before the first compaction.

See the [benchmark](docs/benchmark.md#results-behind-the-default) for measured benefits and costs.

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
| `search_history` | Ranks the parts of the active branch by relevance to a query and shows the top hit at length. Use keywords. Quote part of a query to boost a phrase. Use `/regex/flags` to require a match. Scans are global, not sticky. |
| `read_history` | Reads text around an entry ID from `search_history`. |

Both tools are read-only, belong to the `history` namespace, and return structured output for `codemode` scripts alongside their text output. They search only the active branch of the current session, including entries summarised away by compaction. They don't read other sessions, subagent sessions, or files.

## Behaviour

The model sees the tools only while search is on and the active branch has a compaction. Switching branches with `/tree` can withdraw the tools.

When you need the user's original instructions, pass `priorUserOnly: true` to `search_history`. It searches only user messages summarized away by compaction. Check for later corrections in the visible conversation. Omit the option to search the whole branch, including tool results and assistant replies.

The extension doesn't change the compaction summary. The search tool tells the model to skip a lookup when the visible conversation already settles the question. The executing call (or the script making it) can't match its own query. Earlier searches and other calls in the same message remain searchable.

## Limitations

- A regular expression with nested or bounded wildcards, such as `/.{0,75}(a|b)/`, can take a few hundred milliseconds on a large session.
- The index lives in memory and is rebuilt after a restart or `/reload`.
- Excerpts, linked previews, and reads can be truncated.
